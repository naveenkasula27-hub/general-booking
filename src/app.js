import "dotenv/config";
import dns from "dns";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import cookieParser from "cookie-parser";
import Booking from "./Booking.js";
import Business from "./Business.js";
import { notifyEngine } from "./engine.js";
import { hashPassword, comparePassword, signBusinessToken, setSessionCookie, clearSessionCookie, requireAuth } from "./auth.js";
import { generateSlotsForDate, combineDateTime, formatDisplayTime } from "./slots.js";
import { startReminderScheduler } from "./reminders.js";

// This sandbox doesn't hand Node's resolver the system DNS servers it needs
// for mongodb+srv:// SRV lookups, even though the OS resolver works fine.
// Force a public resolver so Atlas SRV records resolve reliably.
dns.setServers(["8.8.8.8", "1.1.1.1"]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.use(express.json());
app.use(cookieParser());

// ---------- Auth: signup / login / logout / me ----------

app.post("/api/signup", async (req, res) => {
  try {
    const { business_name, slug, owner_email, owner_phone, password, working_hours_start, working_hours_end, slot_duration_minutes, slot_capacity } = req.body;
    if (!business_name || !slug || !owner_email || !password) {
      return res.status(400).json({ error: "business_name, slug, owner_email and password are required" });
    }
    if (!/^[a-z0-9-]+$/.test(slug)) {
      return res.status(400).json({ error: "slug can only contain lowercase letters, numbers and hyphens" });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters" });
    }

    const existingSlug = await Business.findOne({ slug });
    if (existingSlug) return res.status(409).json({ error: "That booking page name is already taken" });

    const existingEmail = await Business.findOne({ owner_email: owner_email.toLowerCase() });
    if (existingEmail) return res.status(409).json({ error: "An account with that email already exists" });

    const password_hash = await hashPassword(password);
    const business = await Business.create({
      business_name, slug, owner_email, owner_phone, password_hash,
      working_hours_start: working_hours_start || "09:00",
      working_hours_end: working_hours_end || "18:00",
      slot_duration_minutes: Number(slot_duration_minutes) || 30,
      slot_capacity: Number(slot_capacity) || 1
    });

    const token = signBusinessToken(business);
    setSessionCookie(res, token);

    res.status(201).json({ business_name: business.business_name, slug: business.slug });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Could not create account" });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { owner_email, password } = req.body;
    if (!owner_email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }

    const business = await Business.findOne({ owner_email: owner_email.toLowerCase() });
    if (!business) return res.status(401).json({ error: "Invalid email or password" });

    const ok = await comparePassword(password, business.password_hash);
    if (!ok) return res.status(401).json({ error: "Invalid email or password" });

    const token = signBusinessToken(business);
    setSessionCookie(res, token);

    res.json({ business_name: business.business_name, slug: business.slug });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Could not log in" });
  }
});

app.post("/api/logout", (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get("/api/me", requireAuth, async (req, res) => {
  const business = await Business.findById(req.businessId);
  if (!business) return res.status(401).json({ error: "Not logged in" });
  res.json({ business_name: business.business_name, slug: business.slug, owner_email: business.owner_email });
});

// ---------- Public, slug-scoped customer routes (no login needed) ----------

app.get("/api/:slug/info", async (req, res) => {
  const business = await Business.findOne({ slug: req.params.slug });
  if (!business) return res.status(404).json({ error: "No business found for that link" });
  res.json({
    business_name: business.business_name,
    slug: business.slug,
    services: business.services.map((s) => ({ id: s._id, name: s.name, price: s.price })),
    staff: business.staff.map((s) => ({ id: s._id, name: s.name }))
  });
});

// Lists bookable slots for a given date, marking which are already full.
// If the business has staff, capacity is checked per staff member (not shared),
// so pass ?staff=Name to see that person's own availability.
app.get("/api/:slug/available-slots", async (req, res) => {
  const business = await Business.findOne({ slug: req.params.slug });
  if (!business) return res.status(404).json({ error: "No business found for that link" });

  const { date, staff } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: "date is required, format YYYY-MM-DD" });
  }
  if (business.staff.length > 0 && !staff) {
    return res.status(400).json({ error: "staff is required for this business" });
  }

  const slots = generateSlotsForDate(business, date);
  const capacity = business.slot_capacity || 1;

  const results = await Promise.all(slots.map(async (slot) => {
    if (slot.isPast) return { ...slot, full: true };
    const at = combineDateTime(date, slot.time);
    const query = {
      business: business._id,
      appointment_at: at,
      status: { $ne: "booking_cancelled" }
    };
    if (staff) query.staff_name = staff;
    const count = await Booking.countDocuments(query);
    return { ...slot, full: count >= capacity };
  }));

  res.json(results);
});

app.post("/api/:slug/bookings", async (req, res) => {
  try {
    const business = await Business.findOne({ slug: req.params.slug });
    if (!business) return res.status(404).json({ error: "No business found for that link" });

    const { customer_name, customer_phone, customer_email, service_name, staff_name, appointment_date, appointment_slot } = req.body;
    if (!customer_name || !customer_phone || !appointment_date || !appointment_slot) {
      return res.status(400).json({ error: "customer_name, customer_phone, appointment_date and appointment_slot are required" });
    }
    if (business.staff.length > 0 && !staff_name) {
      return res.status(400).json({ error: "Please choose who you'd like to book with" });
    }

    const appointment_at = combineDateTime(appointment_date, appointment_slot);
    const appointment_time = formatDisplayTime(appointment_at);

    // Re-check capacity server-side (the slots list the customer saw may be stale)
    const capacity = business.slot_capacity || 1;
    const capacityQuery = {
      business: business._id,
      appointment_at,
      status: { $ne: "booking_cancelled" }
    };
    if (staff_name) capacityQuery.staff_name = staff_name;
    const existingCount = await Booking.countDocuments(capacityQuery);
    if (existingCount >= capacity) {
      return res.status(409).json({ error: "That time slot just got booked by someone else — please pick another." });
    }

    const booking = await Booking.create({
      business: business._id, customer_name, customer_phone, customer_email, service_name, staff_name,
      appointment_time, appointment_at
    });
    await notifyEngine("booking_confirmed", booking, business);

    res.status(201).json(booking);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Could not create booking" });
  }
});

app.get("/api/:slug/bookings/by-phone/:phone", async (req, res) => {
  const business = await Business.findOne({ slug: req.params.slug });
  if (!business) return res.status(404).json({ error: "No business found for that link" });

  const bookings = await Booking.find({
    business: business._id,
    customer_phone: req.params.phone,
    status: { $in: ["booking_confirmed", "appointment_reminder", "cancellation_requested"] }
  }).sort({ createdAt: -1 });
  res.json(bookings);
});

app.post("/api/:slug/bookings/:id/request-cancellation", async (req, res) => {
  try {
    const business = await Business.findOne({ slug: req.params.slug });
    if (!business) return res.status(404).json({ error: "No business found for that link" });

    const booking = await Booking.findOne({ _id: req.params.id, business: business._id });
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (!["booking_confirmed", "appointment_reminder"].includes(booking.status)) {
      return res.status(400).json({ error: "This booking can't be cancelled right now" });
    }

    booking.status = "cancellation_requested";
    await booking.save();
    await notifyEngine("cancellation_requested", booking, business);

    res.json(booking);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Could not request cancellation" });
  }
});

// ---------- Owner-only dashboard routes (login required) ----------

app.get("/api/dashboard/settings", requireAuth, async (req, res) => {
  const business = await Business.findById(req.businessId);
  if (!business) return res.status(401).json({ error: "Not logged in" });
  res.json({
    business_name: business.business_name,
    slug: business.slug,
    owner_phone: business.owner_phone,
    working_hours_start: business.working_hours_start,
    working_hours_end: business.working_hours_end,
    slot_duration_minutes: business.slot_duration_minutes,
    slot_capacity: business.slot_capacity,
    reminder_hours_before: business.reminder_hours_before
  });
});

app.patch("/api/dashboard/settings", requireAuth, async (req, res) => {
  try {
    const business = await Business.findById(req.businessId);
    if (!business) return res.status(401).json({ error: "Not logged in" });

    const { business_name, owner_phone, working_hours_start, working_hours_end, slot_duration_minutes, slot_capacity, reminder_hours_before } = req.body;

    if (business_name) business.business_name = business_name;
    if (owner_phone !== undefined) business.owner_phone = owner_phone;
    if (working_hours_start) business.working_hours_start = working_hours_start;
    if (working_hours_end) business.working_hours_end = working_hours_end;
    if (slot_duration_minutes) business.slot_duration_minutes = Number(slot_duration_minutes);
    if (slot_capacity) business.slot_capacity = Number(slot_capacity);
    if (reminder_hours_before !== undefined) business.reminder_hours_before = Number(reminder_hours_before);

    await business.save();
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Could not save settings" });
  }
});

app.get("/api/dashboard/analytics", requireAuth, async (req, res) => {
  const businessId = req.businessId;
  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const statuses = ["booking_confirmed", "appointment_reminder", "booking_completed", "booking_cancelled", "cancellation_requested"];

  const [total, last7Days, last30Days, byStatusCounts, topServices] = await Promise.all([
    Booking.countDocuments({ business: businessId }),
    Booking.countDocuments({ business: businessId, createdAt: { $gte: sevenDaysAgo } }),
    Booking.countDocuments({ business: businessId, createdAt: { $gte: thirtyDaysAgo } }),
    Promise.all(statuses.map((s) => Booking.countDocuments({ business: businessId, status: s }))),
    Booking.aggregate([
      { $match: { business: new mongoose.Types.ObjectId(businessId), service_name: { $nin: ["", null] } } },
      { $group: { _id: "$service_name", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 5 }
    ])
  ]);

  const by_status = {};
  statuses.forEach((s, i) => { by_status[s] = byStatusCounts[i]; });

  res.json({
    total,
    last_7_days: last7Days,
    last_30_days: last30Days,
    by_status,
    top_services: topServices.map((t) => ({ name: t._id, count: t.count }))
  });
});

// Week glance: 7 consecutive days starting at `start`, each with a booking count.
app.get("/api/dashboard/week-schedule", requireAuth, async (req, res) => {
  const business = await Business.findById(req.businessId);
  if (!business) return res.status(401).json({ error: "Not logged in" });

  const { start } = req.query;
  if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    return res.status(400).json({ error: "start is required, format YYYY-MM-DD" });
  }

  const [y, m, d] = start.split("-").map(Number);
  const dayInfo = [];
  for (let i = 0; i < 7; i++) {
    const dayDate = new Date(y, m - 1, d + i);
    const dateStr = `${dayDate.getFullYear()}-${String(dayDate.getMonth() + 1).padStart(2, "0")}-${String(dayDate.getDate()).padStart(2, "0")}`;
    const dayStart = combineDateTime(dateStr, "00:00");
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    dayInfo.push({ dateStr, dayDate, dayStart, dayEnd });
  }

  // One query for the whole week instead of 7 separate round trips, one per day.
  const weekStart = dayInfo[0].dayStart;
  const weekEnd = dayInfo[6].dayEnd;
  const bookings = await Booking.find(
    { business: business._id, appointment_at: { $gte: weekStart, $lt: weekEnd }, status: { $ne: "booking_cancelled" } },
    { appointment_at: 1 }
  );

  const days = dayInfo.map(({ dateStr, dayDate, dayStart, dayEnd }) => {
    const count = bookings.filter((b) => b.appointment_at >= dayStart && b.appointment_at < dayEnd).length;
    return {
      date: dateStr,
      weekday: dayDate.toLocaleDateString("en-IN", { weekday: "short" }),
      day_num: dayDate.getDate(),
      count
    };
  });

  res.json(days);
});

// Day schedule: every working-hour slot for that date, with whatever booking sits in it (if any).
app.get("/api/dashboard/day-schedule", requireAuth, async (req, res) => {
  const business = await Business.findById(req.businessId);
  if (!business) return res.status(401).json({ error: "Not logged in" });

  const { date } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: "date is required, format YYYY-MM-DD" });
  }

  const slots = generateSlotsForDate(business, date);
  const dayStart = combineDateTime(date, "00:00");
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

  const bookings = await Booking.find({
    business: business._id,
    appointment_at: { $gte: dayStart, $lt: dayEnd },
    status: { $ne: "booking_cancelled" }
  });

  const results = slots.map((slot) => {
    const at = combineDateTime(date, slot.time);
    const matches = bookings.filter((b) => b.appointment_at && b.appointment_at.getTime() === at.getTime());
    return { time: slot.time, time12: slot.time12, bookings: matches };
  });

  res.json(results);
});

app.get("/api/dashboard/services", requireAuth, async (req, res) => {
  const business = await Business.findById(req.businessId);
  if (!business) return res.status(401).json({ error: "Not logged in" });
  res.json(business.services.map((s) => ({ id: s._id, name: s.name, price: s.price })));
});

app.post("/api/dashboard/services", requireAuth, async (req, res) => {
  const { name, price } = req.body;
  if (!name) return res.status(400).json({ error: "name is required" });

  const business = await Business.findById(req.businessId);
  if (!business) return res.status(401).json({ error: "Not logged in" });

  business.services.push({ name, price: price || "" });
  await business.save();
  res.status(201).json(business.services.map((s) => ({ id: s._id, name: s.name, price: s.price })));
});

app.delete("/api/dashboard/services/:id", requireAuth, async (req, res) => {
  const business = await Business.findById(req.businessId);
  if (!business) return res.status(401).json({ error: "Not logged in" });

  business.services = business.services.filter((s) => s._id.toString() !== req.params.id);
  await business.save();
  res.json(business.services.map((s) => ({ id: s._id, name: s.name, price: s.price })));
});

app.get("/api/dashboard/staff", requireAuth, async (req, res) => {
  const business = await Business.findById(req.businessId);
  if (!business) return res.status(401).json({ error: "Not logged in" });
  res.json(business.staff.map((s) => ({ id: s._id, name: s.name })));
});

app.post("/api/dashboard/staff", requireAuth, async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: "name is required" });

  const business = await Business.findById(req.businessId);
  if (!business) return res.status(401).json({ error: "Not logged in" });

  business.staff.push({ name });
  await business.save();
  res.status(201).json(business.staff.map((s) => ({ id: s._id, name: s.name })));
});

app.delete("/api/dashboard/staff/:id", requireAuth, async (req, res) => {
  const business = await Business.findById(req.businessId);
  if (!business) return res.status(401).json({ error: "Not logged in" });

  business.staff = business.staff.filter((s) => s._id.toString() !== req.params.id);
  await business.save();
  res.json(business.staff.map((s) => ({ id: s._id, name: s.name })));
});

app.get("/api/dashboard/bookings", requireAuth, async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
  const skip = Math.max(parseInt(req.query.skip, 10) || 0, 0);

  const bookings = await Booking.find({ business: req.businessId })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit + 1);

  const hasMore = bookings.length > limit;
  res.json({ bookings: bookings.slice(0, limit), hasMore });
});

app.patch("/api/dashboard/bookings/:id/status", requireAuth, async (req, res) => {
  try {
    const { status } = req.body;
    const allowed = ["booking_confirmed", "appointment_reminder", "booking_completed", "booking_cancelled"];
    if (!allowed.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${allowed.join(", ")}` });
    }

    const booking = await Booking.findOneAndUpdate(
      { _id: req.params.id, business: req.businessId },
      { status },
      { new: true }
    );
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    const business = await Business.findById(req.businessId);
    await notifyEngine(status, booking, business);

    res.json(booking);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Could not update booking" });
  }
});

app.patch("/api/dashboard/bookings/:id/approve-cancellation", requireAuth, async (req, res) => {
  try {
    const booking = await Booking.findOne({ _id: req.params.id, business: req.businessId });
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.status !== "cancellation_requested") {
      return res.status(400).json({ error: "No pending cancellation request for this booking" });
    }

    booking.status = "booking_cancelled";
    await booking.save();

    const business = await Business.findById(req.businessId);
    await notifyEngine("booking_cancelled", booking, business);

    res.json(booking);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Could not approve cancellation" });
  }
});

app.patch("/api/dashboard/bookings/:id/reject-cancellation", requireAuth, async (req, res) => {
  try {
    const booking = await Booking.findOne({ _id: req.params.id, business: req.businessId });
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.status !== "cancellation_requested") {
      return res.status(400).json({ error: "No pending cancellation request for this booking" });
    }

    booking.status = "booking_confirmed";
    await booking.save();

    const business = await Business.findById(req.businessId);
    await notifyEngine("cancellation_rejected", booking, business);

    res.json(booking);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Could not reject cancellation" });
  }
});

// ---------- Pages ----------
// Legacy links (used in the unitywebworks.com homepage card) keep working
// by redirecting to the "demo" business's pages.
app.get("/book.html", (req, res) => res.redirect("/demo/book"));
app.get("/dashboard.html", (req, res) => res.redirect("/dashboard"));

// Every business's public booking page: /:slug/book
// (the slug itself is read client-side from the URL)
app.get("/:slug/book", (req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "book.html"));
});

app.get("/dashboard", (req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "dashboard.html"));
});

app.use(express.static(path.join(__dirname, "..", "public")));

const start = async () => {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log("MongoDB connected");

    const port = process.env.PORT || 8001;
    app.listen(port, () => console.log(`general-booking running on port ${port}`));

    startReminderScheduler();
  } catch (err) {
    console.error("DB connection failed:", err);
  }
};

start();
