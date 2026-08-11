require('dotenv').config();
const express = require('express');
const mqtt = require('mqtt');
const cors = require('cors');
const path = require('path');
const mongoose = require('mongoose');

const app = express();
app.use(express.json());
app.use(cors());

const ADMIN_PIN = process.env.ADMIN_PIN || '8888';

let activeSessions = { machine1: null, machine2: null };
let hardwareStatus = { machine1: 'OFFLINE', machine2: 'OFFLINE' }; 

// ==========================================
// 1. MONGODB ATLAS SETUP
// ==========================================
const mongoURI = process.env.MONGO_URI;

mongoose.connect(mongoURI)
    .then(() => {
        console.log('[DATABASE] Successfully connected to MongoDB Atlas!');
        restoreTimers(); 
    })
    .catch(err => console.error('[DATABASE] MongoDB connection error:', err));

const bookingSchema = new mongoose.Schema({
    booking_id: { type: String, required: true, unique: true }, 
    name: { type: String, required: true },
    phone: { type: String, required: true },
    machine_id: { type: String, required: true },
    slots: { type: Number, required: true },
    player_type: { type: String, required: true }, 
    scheduled_start: { type: Number, required: true },
    scheduled_end: { type: Number, required: true },
    created_at: { type: Date, default: Date.now }
});
const Booking = mongoose.model('Booking', bookingSchema);

const clubCodeSchema = new mongoose.Schema({
    code: { type: String, required: true, unique: true }, 
    max_uses: { type: Number, default: 1 },               
    current_uses: { type: Number, default: 0 },           
    max_duration: { type: Number, default: 15 },          
    is_active: { type: Boolean, default: true }
});
const ClubCode = mongoose.model('ClubCode', clubCodeSchema);

// ==========================================
// 2. CRASH-PROOF TIMER RESTORATION
// ==========================================
async function restoreTimers() {
    const now = Date.now();
    try {
        const pendingBookings = await Booking.find({ scheduled_end: { $gt: now } });
        let restoredCount = 0;

        pendingBookings.forEach(b => {
            const delayToEnd = b.scheduled_end - now;
            const machineTopic = `goosball/${b.machine_id}/servo`;

            if (now >= b.scheduled_start) {
                activeSessions[b.machine_id] = b.scheduled_end;
            }

            setTimeout(() => {
                mqttClient.publish(machineTopic, 'SESSION_END'); 
                if (Date.now() >= activeSessions[b.machine_id]) activeSessions[b.machine_id] = null;
            }, delayToEnd);

            restoredCount++;
        });
        console.log(`[SYSTEM] Crash-Proofing Active: Restored ${restoredCount} pending close timers.`);
    } catch (err) { console.error('[SYSTEM] Failed to restore timers:', err); }
}

// ==========================================
// 3. MQTT SETUP & TELEMETRY
// ==========================================
const mqttClient = mqtt.connect('mqtt://broker.hivemq.com');
mqttClient.on('connect', () => {
    console.log('[MQTT] Backend server connected!');
    mqttClient.subscribe('goosball/machine1/status');
    mqttClient.subscribe('goosball/machine2/status');
});

mqttClient.on('message', (topic, message) => {
    const msg = message.toString();
    if (topic === 'goosball/machine1/status') hardwareStatus.machine1 = msg;
    if (topic === 'goosball/machine2/status') hardwareStatus.machine2 = msg;
});

// ==========================================
// 4. PUBLIC ROUTES & API
// ==========================================
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.get('/api/status', (req, res) => {
    const now = Date.now();
    const status = { machine1: { isBooked: false, remainingMs: 0 }, machine2: { isBooked: false, remainingMs: 0 } };
    if (activeSessions.machine1 && activeSessions.machine1 > now) {
        status.machine1 = { isBooked: true, remainingMs: activeSessions.machine1 - now };
    } else { activeSessions.machine1 = null; }
    if (activeSessions.machine2 && activeSessions.machine2 > now) {
        status.machine2 = { isBooked: true, remainingMs: activeSessions.machine2 - now };
    } else { activeSessions.machine2 = null; }
    return res.json(status);
});

app.get('/api/schedule/:machine_id', async (req, res) => {
    try {
        const { machine_id } = req.params;
        const now = Date.now();
        const windowStart = now - 24 * 60 * 60 * 1000;
        const windowEnd = now + 36 * 60 * 60 * 1000;
        const bookings = await Booking.find({ machine_id: machine_id, scheduled_end: { $gt: windowStart }, scheduled_start: { $lt: windowEnd } }, 'scheduled_start scheduled_end -_id').sort({ scheduled_start: 1 });
        return res.json(bookings);
    } catch (err) { return res.status(500).json({ error: 'Failed to fetch schedule.' }); }
});

app.post('/api/submit-customer', async (req, res) => {
    const { name, phone, slots, machine_id, scheduledStart: scheduledStartInput, playerType, clubCode } = req.body;
    if (!name || !phone || !machine_id) return res.status(400).json({ error: 'Missing required details!' });

    let slotCount = parseInt(slots);
    let requestedStart = Date.now();

    if (playerType === 'club') {
        if (!clubCode) return res.status(400).json({ error: 'Club PIN is required!' });
        const validCode = await ClubCode.findOne({ code: clubCode, is_active: true });
        if (!validCode) return res.status(404).json({ error: 'Invalid Club PIN.' });
        if (validCode.current_uses >= validCode.max_uses) return res.status(403).json({ error: 'This Club PIN has already been used!' });
        slotCount = 15; validCode.current_uses += 1; await validCode.save();
    }

    const durationMs = slotCount * 60000;
    if (scheduledStartInput !== undefined && scheduledStartInput !== null) {
        requestedStart = Number(scheduledStartInput);
        if (!Number.isFinite(requestedStart)) return res.status(400).json({ error: 'Invalid scheduled time.' });
        if (requestedStart < Date.now() - 60000) return res.status(400).json({ error: 'Cannot book a time in the past!' });
    }

    const requestedEnd = requestedStart + durationMs;

    try {
        const overlappingBookings = await Booking.find({ machine_id: machine_id, scheduled_end: { $gt: requestedStart }, scheduled_start: { $lt: requestedEnd } });
        if (overlappingBookings.length > 0) return res.status(409).json({ error: 'This time slot is already booked!' });

        const generatedBookingId = 'ID-' + Math.floor(100000 + Math.random() * 900000);

        const newBooking = new Booking({ 
            booking_id: generatedBookingId, 
            name, 
            phone, 
            machine_id, 
            slots: slotCount, 
            player_type: playerType, 
            scheduled_start: requestedStart, 
            scheduled_end: requestedEnd 
        });
        await newBooking.save();

        const delayToStart = Math.max(0, requestedStart - Date.now());
        const machineTopic = `goosball/${machine_id}/servo`;

        setTimeout(() => {
            mqttClient.publish(machineTopic, 'SESSION_END');
            if (Date.now() >= activeSessions[machine_id]) activeSessions[machine_id] = null;
        }, delayToStart + durationMs);

        return res.status(200).json({ status: 'success', message: 'Booking confirmed! Use your ID to unlock.', booking_id: generatedBookingId, machine_id });
    } catch (err) { return res.status(500).json({ error: 'Failed to communicate with database.' }); }
});

// ==========================================
// LIGHTWEIGHT RATE LIMITER (protects the public lookup below from ID-enumeration/scraping)
// ==========================================
const lookupAttempts = new Map(); // ip -> [timestamps]
function lookupRateLimit(req, res, next) {
    const ip = req.ip;
    const now = Date.now();
    const windowMs = 60 * 1000;
    const maxRequests = 20;
    const attempts = (lookupAttempts.get(ip) || []).filter(t => now - t < windowMs);
    if (attempts.length >= maxRequests) return res.status(429).json({ error: 'Too many lookups. Please wait a moment.' });
    attempts.push(now);
    lookupAttempts.set(ip, attempts);
    next();
}

// Public, read-only booking lookup used to preview a booking before unlocking.
// Deliberately returns nothing beyond { status: 'expired' } for stale bookings -
// customer name / table / time are only ever revealed for a currently valid (active or upcoming) slot.
app.get('/api/booking/:id', lookupRateLimit, async (req, res) => {
    try {
        const bookingId = String(req.params.id || '').toUpperCase();
        const booking = await Booking.findOne({ booking_id: bookingId }, 'name machine_id scheduled_start scheduled_end');
        if (!booking) return res.status(404).json({ error: 'Booking not found.' });

        const now = Date.now();
        let status;
        if (now < booking.scheduled_start) status = 'upcoming';
        else if (now <= booking.scheduled_end) status = 'active';
        else status = 'expired';

        if (status === 'expired') return res.json({ status: 'expired' });

        return res.json({
            status,
            name: booking.name,
            machine_id: booking.machine_id,
            scheduled_start: booking.scheduled_start,
            scheduled_end: booking.scheduled_end
        });
    } catch (err) { return res.status(500).json({ error: 'Lookup failed.' }); }
});

app.post('/api/unlock-door', async (req, res) => {
    const { booking_id } = req.body;
    if (!booking_id) return res.status(400).json({ error: 'Booking ID required.' });

    try {
        const booking = await Booking.findOne({ booking_id: booking_id.toUpperCase() });
        if (!booking) return res.status(404).json({ error: 'Invalid Booking ID.' });

        const now = Date.now();
        
        if (now < booking.scheduled_start) {
            const timeString = new Date(booking.scheduled_start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
            return res.status(403).json({ error: `Too early! Your slot starts at ${timeString}` });
        }
        
        if (now > booking.scheduled_end) {
            return res.status(403).json({ error: 'This booking has already expired.' });
        }

        const machineTopic = `goosball/${booking.machine_id}/servo`;
        mqttClient.publish(machineTopic, 'PAYMENT_SUCCESS');
        activeSessions[booking.machine_id] = booking.scheduled_end; 

        return res.json({ success: true, message: 'Door unlocked!', machine_id: booking.machine_id });
    } catch (err) {
        return res.status(500).json({ error: 'Database error.' });
    }
});

// ==========================================
// 5. HIDDEN ADMIN DASHBOARD & API
// ==========================================
const verifyAdmin = (req, res, next) => {
    if (req.headers['x-admin-pin'] === ADMIN_PIN) return next();
    return res.status(401).json({ error: 'Unauthorized Access' });
};

app.post('/api/admin/login', (req, res) => {
    if (req.body.pin === ADMIN_PIN) res.json({ success: true }); else res.status(401).json({ error: 'Invalid PIN' });
});

app.get('/api/admin/bookings', verifyAdmin, async (req, res) => {
    try { const bookings = await Booking.find().sort({ created_at: -1 }).limit(30); res.json(bookings); } catch (err) { res.status(500).json({ error: 'Error fetching bookings' }); }
});

app.get('/api/admin/codes', verifyAdmin, async (req, res) => {
    try { const codes = await ClubCode.find().sort({ _id: -1 }); res.json(codes); } catch (err) { res.status(500).json({ error: 'Error fetching codes' }); }
});

app.post('/api/admin/codes', verifyAdmin, async (req, res) => {
    try { const newCode = new ClubCode({ code: req.body.code, max_uses: req.body.max_uses, max_duration: 15 }); await newCode.save(); res.json({ success: true }); } catch (err) { res.status(500).json({ error: 'Failed to create code.' }); }
});

app.post('/api/admin/override', verifyAdmin, (req, res) => {
    mqttClient.publish(`goosball/${req.body.machine_id}/servo`, 'PAYMENT_SUCCESS');
    res.json({ success: true });
});

app.post('/api/admin/quick-test', verifyAdmin, (req, res) => {
    const { machine_id } = req.body;
    const machineTopic = `goosball/${machine_id}/servo`;
    mqttClient.publish(machineTopic, 'PAYMENT_SUCCESS'); 
    setTimeout(() => { mqttClient.publish(machineTopic, 'SESSION_END'); }, 60000); 
    res.json({ success: true });
});

app.get('/api/admin/dashboard-data', verifyAdmin, async (req, res) => {
    try {
        const bookings = await Booking.find({}, 'slots player_type');
        let totalRevenue = 0; let totalClubGames = 0; let totalMinutes = 0;
        
        bookings.forEach(b => {
            totalMinutes += b.slots;
            if (b.player_type === 'external') totalRevenue += (b.slots * 10); 
            else if (b.player_type === 'club') totalClubGames += 1;
        });

        res.json({
            analytics: { totalRevenue, totalMinutes, totalClubGames, totalBookings: bookings.length },
            hardware: hardwareStatus
        });
    } catch (err) { res.status(500).json({ error: 'Failed to fetch analytics.' }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`Server running at http://localhost:${PORT}`));