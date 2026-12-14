import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { db, queueEvents } from './server/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

app.use(express.json());

// Helper to extract authenticated user from header, body or query
async function getCallerUser(req: Request) {
  const userId =
    (req.headers['x-user-id'] as string) ||
    (req.body?.callerUserId as string) ||
    (req.query?.callerUserId as string);
  if (!userId) return null;
  return await db.getUserById(userId);
}

// Automatically populate callerUserId from x-user-id header
app.use((req: Request, _res: Response, next) => {
  const callerHeader = req.headers['x-user-id'] as string;
  if (callerHeader) {
    if (req.body && typeof req.body === 'object' && !req.body.callerUserId) {
      req.body.callerUserId = callerHeader;
    }
  }
  next();
});

// Enforce Admin authorization for all /api/admin/* endpoints
app.use('/api/admin', async (req: Request, res: Response, next) => {
  const user = await getCallerUser(req);
  if (!user || user.role !== 'admin') {
    return res.status(403).json({ error: 'Access denied: Hospital Administrator role required.' });
  }
  next();
});

// SSE Clients for real-time queue updates
const sseClients: Response[] = [];

queueEvents.on('change', () => {
  const payload = JSON.stringify({ type: 'QUEUE_UPDATE', timestamp: Date.now() });
  sseClients.forEach((client) => {
    try {
      client.write(`data: ${payload}\n\n`);
    } catch {
      // Ignore dropped connections
    }
  });
});

// SSE endpoint
app.get('/api/events', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  sseClients.push(res);
  res.write(`data: ${JSON.stringify({ type: 'CONNECTED', timestamp: Date.now() })}\n\n`);

  req.on('close', () => {
    const idx = sseClients.indexOf(res);
    if (idx !== -1) sseClients.splice(idx, 1);
  });
});

// SYSTEM HEALTH CHECK (Internal Database)
app.get('/api/health', (_req: Request, res: Response) => {
  const health = db.checkHealth();
  res.json(health);
});

// AUTH API
// Login: supports phone number OR email + password
app.post('/api/auth/login', async (req: Request, res: Response) => {
  const { identifier, password, email, phone, name } = req.body;
  const loginId = identifier || phone || email || name;

  if (!loginId || !password) {
    return res.status(400).json({ error: 'Please enter your registered phone number, email, or full name, and your password.' });
  }

  try {
    const user = await db.authenticate(loginId, password);
    let doctor = null;
    if (user.role === 'doctor') {
      if (user.doctorId) {
        doctor = await db.getDoctorById(user.doctorId);
      }
      if (!doctor) {
        doctor = await db.getDoctorByUserId(user.id);
      }
      if (!doctor) {
        doctor = await db.ensureDoctorProfileForUser(user);
      }
    }
    return res.json({ user, doctor });
  } catch (err: any) {
    return res.status(401).json({ error: err.message || 'Invalid credentials' });
  }
});

// Patient Registration
app.post('/api/auth/register-patient', async (req: Request, res: Response) => {
  const { name, phone, password, email, dateOfBirth, age, gender } = req.body;

  if (!name || !phone || !password) {
    return res.status(400).json({ error: 'Full name, phone number, and password are required.' });
  }

  try {
    const user = await db.registerPatient({
      name,
      phone,
      password,
      email,
      dateOfBirth,
      age: age ? parseInt(age, 10) : undefined,
      gender,
    });
    return res.status(201).json({ user });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Patient registration failed' });
  }
});

// Doctor Registration - Full registration with immediate portal access
app.post('/api/auth/register-doctor', async (req: Request, res: Response) => {
  const {
    name,
    phone,
    email,
    password,
    departmentId,
    specialization,
    qualification,
    hospitalDetails,
    room,
    avgConsultationMinutes,
    scheduleDays,
    startTime,
    endTime,
    is24Hours,
    photoUrl,
  } = req.body;

  if (!name || !phone || !email || !password || !departmentId || !specialization || !qualification) {
    return res.status(400).json({
      error: 'Doctor name, phone, email, password, department, specialization, and qualification are required.',
    });
  }

  try {
    const result = await db.registerDoctor({
      name,
      phone,
      email,
      password,
      departmentId,
      specialization,
      qualification,
      hospitalDetails,
      room,
      avgConsultationMinutes: avgConsultationMinutes ? parseInt(avgConsultationMinutes, 10) : undefined,
      scheduleDays,
      startTime: is24Hours ? '00:00' : (startTime || '00:00'),
      endTime: is24Hours ? '24:00' : (endTime || '24:00'),
      is24Hours,
      photoUrl,
    });
    return res.status(201).json({
      user: result.user,
      doctor: result.doctor,
      message: 'Doctor account registered successfully. Doctor portal access granted.',
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Doctor registration failed' });
  }
});

// DEPARTMENTS API
app.get('/api/departments', async (_req: Request, res: Response) => {
  const departments = await db.getDepartments();
  res.json({ departments });
});

app.patch('/api/admin/departments/:id', async (req: Request, res: Response) => {
  const { isActive, description, floor } = req.body;
  try {
    const updated = await db.updateDepartment(req.params.id, { isActive, description, floor });
    res.json({ department: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// DOCTORS API
app.get('/api/doctors', async (req: Request, res: Response) => {
  const departmentId = req.query.departmentId as string | undefined;
  const all = req.query.all === 'true';
  const doctors = await db.getDoctors({
    departmentId,
    all,
  });
  res.json({ doctors });
});

app.get('/api/doctors/:id', async (req: Request, res: Response) => {
  const doctor = await db.getDoctorById(req.params.id);
  if (!doctor) return res.status(404).json({ error: 'Doctor not found' });
  res.json({ doctor });
});

app.patch('/api/doctors/:id/status', async (req: Request, res: Response) => {
  const { status, statusMessage, isQueuePaused } = req.body;
  try {
    const updated = await db.updateDoctorStatus(req.params.id, status, statusMessage, isQueuePaused);
    res.json({ doctor: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Break control endpoint (15-Minute Break)
app.post('/api/doctors/:id/break', async (req: Request, res: Response) => {
  const { action, durationMinutes, callerUserId } = req.body;
  try {
    let updated;
    if (action === 'start') {
      updated = await db.startDoctorBreak(req.params.id, durationMinutes || 15, callerUserId);
    } else {
      updated = await db.endDoctorBreak(req.params.id, callerUserId);
    }
    res.json({
      doctor: updated,
      message: action === 'start' ? '15-minute break started' : 'Break ended',
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Queue pause/resume endpoint
app.post('/api/doctors/:id/pause-queue', async (req: Request, res: Response) => {
  const { isQueuePaused, callerUserId } = req.body;
  if (typeof isQueuePaused !== 'boolean') {
    return res.status(400).json({ error: 'isQueuePaused boolean required' });
  }
  try {
    const updated = await db.setDoctorQueuePaused(req.params.id, isQueuePaused, callerUserId);
    res.json({
      doctor: updated,
      message: isQueuePaused ? 'Queue paused temporarily' : 'Queue resumed successfully',
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/doctors/:id/schedule', async (req: Request, res: Response) => {
  const { schedule, avgConsultationMinutes, room, specialization, qualification, hospitalDetails } = req.body;
  try {
    const updated = await db.updateDoctorSchedule(req.params.id, {
      schedule,
      avgConsultationMinutes,
      room,
      specialization,
      qualification,
      hospitalDetails,
    });
    res.json({ doctor: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// ADMIN DOCTOR VERIFICATION & MANAGEMENT
app.post('/api/admin/doctors', async (req: Request, res: Response) => {
  try {
    const result = await db.createDoctorByAdmin(req.body);
    res.status(201).json({ doctor: result.doctor, user: result.user, message: 'Doctor added successfully to the hospital database.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to add doctor' });
  }
});

app.patch('/api/admin/doctors/:id', async (req: Request, res: Response) => {
  try {
    const updated = await db.updateDoctorByAdmin(req.params.id, req.body);
    res.json({ doctor: updated, message: 'Doctor profile updated successfully.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to update doctor' });
  }
});

app.patch('/api/admin/doctors/:id/toggle-active', async (req: Request, res: Response) => {
  try {
    const updated = await db.toggleDoctorActive(req.params.id);
    res.json({
      doctor: updated,
      message: updated.isActive === false ? 'Doctor account deactivated.' : 'Doctor account activated and available.',
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to toggle doctor status' });
  }
});

app.delete('/api/admin/doctors/:id', async (req: Request, res: Response) => {
  try {
    await db.deleteDoctor(req.params.id);
    res.json({ success: true, message: 'Doctor account deleted safely. Historical appointment records preserved.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to delete doctor' });
  }
});

app.post('/api/admin/doctors/:id/approve', async (req: Request, res: Response) => {
  try {
    const approved = await db.approveDoctor(req.params.id);
    res.json({ doctor: approved, message: 'Doctor verified and approved for patient bookings.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/doctors/:id/reject', async (req: Request, res: Response) => {
  const { reason } = req.body;
  try {
    const rejected = await db.rejectDoctor(req.params.id, reason);
    res.json({ doctor: rejected, message: 'Doctor registration rejected.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// ADMIN PATIENT MANAGEMENT
app.get('/api/admin/patients', async (_req: Request, res: Response) => {
  try {
    const patients = await db.getAllPatients();
    res.json({ patients });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/patients', async (req: Request, res: Response) => {
  const { name, phone, password, email, dateOfBirth, age, gender } = req.body;
  if (!name || !phone || !password) {
    return res.status(400).json({ error: 'Patient full name, phone number, and password are required.' });
  }

  try {
    const newPatient = await db.registerPatient({
      name,
      phone,
      password,
      email,
      dateOfBirth,
      age: age ? parseInt(age, 10) : undefined,
      gender,
    });
    res.status(201).json({
      patient: newPatient,
      message: `Patient ${newPatient.name} registered successfully with ID ${newPatient.id}.`,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to register patient' });
  }
});

app.patch('/api/admin/patients/:id', async (req: Request, res: Response) => {
  try {
    const updated = await db.updatePatientByAdmin(req.params.id, req.body);
    res.json({ patient: updated, message: 'Patient profile updated successfully.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to update patient' });
  }
});

app.patch('/api/admin/patients/:id/toggle-active', async (req: Request, res: Response) => {
  try {
    const updated = await db.togglePatientActive(req.params.id);
    res.json({
      patient: updated,
      message: updated.isDeactivated ? 'Patient account deactivated.' : 'Patient account activated.',
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to toggle patient status' });
  }
});

app.delete('/api/admin/patients/:id', async (req: Request, res: Response) => {
  try {
    await db.deletePatient(req.params.id);
    res.json({ success: true, message: 'Patient account deleted safely. Historical appointment records preserved.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to delete patient' });
  }
});

// ADMIN APPOINTMENT MANAGEMENT
app.post('/api/admin/appointments/:id/cancel', async (req: Request, res: Response) => {
  const { reason } = req.body;
  try {
    const appt = await db.cancelAppointment(req.params.id, undefined, reason || 'Cancelled by hospital administration');
    res.json({ appointment: appt, message: 'Appointment cancelled.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/appointments/:id/reschedule', async (req: Request, res: Response) => {
  const { newDate, newSlot } = req.body;
  if (!newDate || !newSlot) {
    return res.status(400).json({ error: 'newDate and newSlot are required' });
  }
  try {
    const appt = await db.rescheduleAppointment(req.params.id, undefined, newDate, newSlot);
    res.json({ appointment: appt, message: 'Appointment rescheduled successfully.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/appointments/book', async (req: Request, res: Response) => {
  const { patientId, doctorId, departmentId, date, timeSlot, reasonForVisit } = req.body;

  if (!patientId || !doctorId || !departmentId || !date || !timeSlot) {
    return res.status(400).json({
      error: 'patientId, doctorId, departmentId, date, and timeSlot are required to book an appointment.',
    });
  }

  try {
    const appointment = await db.bookAppointmentByAdmin({
      patientId,
      doctorId,
      departmentId,
      date,
      timeSlot,
      reasonForVisit,
    });
    res.status(201).json({
      appointment,
      message: `Appointment successfully booked for ${appointment.patientName} (Token ${appointment.tokenNumber}).`,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Admin booking failed' });
  }
});

// APPOINTMENTS API
app.get('/api/appointments', async (req: Request, res: Response) => {
  const { patientId, doctorId, departmentId, date, status } = req.query;
  const callerUser = await getCallerUser(req);

  let targetPatientId = patientId as string | undefined;
  // If caller is a patient who explicitly passed another patient's ID, forbid it
  if (callerUser && callerUser.role === 'patient') {
    if (targetPatientId && targetPatientId !== callerUser.id) {
      return res.status(403).json({ error: "Access denied: Patients can access only their own records." });
    }
  }

  const appointments = await db.getAppointments({
    patientId: targetPatientId,
    doctorId: doctorId as string | undefined,
    departmentId: departmentId as string | undefined,
    date: date as string | undefined,
    status: status as any,
  });

  // Requirement #9 & #10: Protect patient privacy by masking personal data for other users
  const sanitized = appointments.map((appt) => {
    const isOwner = callerUser && (callerUser.id === appt.patientId);
    const isConsultingDoctor = callerUser && callerUser.role === 'doctor' && (callerUser.doctorId === appt.doctorId || callerUser.id === appt.doctorId);
    const isAdmin = callerUser && callerUser.role === 'admin';

    if (isOwner || isConsultingDoctor || isAdmin) {
      return appt; // Return full verified details
    }

    // Mask personal information for public / other patients viewing the live queue
    return {
      id: appt.id,
      tokenNumber: appt.tokenNumber,
      doctorId: appt.doctorId,
      departmentId: appt.departmentId,
      date: appt.date,
      timeSlot: appt.timeSlot,
      status: appt.status,
      queuePosition: appt.queuePosition,
      estimatedWaitMinutes: appt.estimatedWaitMinutes,
      createdAt: appt.createdAt,
      checkedInAt: appt.checkedInAt,
      consultationStartedAt: appt.consultationStartedAt,
      consultationCompletedAt: appt.consultationCompletedAt,
      patientName: 'Patient in Queue',
      patientPhone: undefined,
      patientAge: undefined,
      patientGender: undefined,
      reasonForVisit: 'Consultation',
      notes: undefined,
    };
  });

  res.json({ appointments: sanitized });
});

app.get('/api/appointments/:id', async (req: Request, res: Response) => {
  const appt = await db.getAppointmentById(req.params.id);
  if (!appt) return res.status(404).json({ error: 'Appointment not found' });

  const callerUser = await getCallerUser(req);
  const isOwner = callerUser && (callerUser.id === appt.patientId);
  const isConsultingDoctor = callerUser && callerUser.role === 'doctor' && (callerUser.doctorId === appt.doctorId || callerUser.id === appt.doctorId);
  const isAdmin = callerUser && callerUser.role === 'admin';

  if (callerUser && !isOwner && !isConsultingDoctor && !isAdmin) {
    return res.status(403).json({ error: "Access denied: Patients can access only their own records." });
  }

  res.json({ appointment: appt });
});

app.post('/api/appointments', async (req: Request, res: Response) => {
  const {
    patientId,
    patientName,
    patientPhone,
    patientAge,
    patientGender,
    doctorId,
    departmentId,
    date,
    timeSlot,
    reasonForVisit,
  } = req.body;

  if (!patientId || !patientName || !doctorId || !departmentId || !date || !timeSlot) {
    return res.status(400).json({ error: 'Missing required appointment parameters. Patients must be signed in.' });
  }

  // Allow bookings by registered patients, hospital administrators, or doctors on behalf of patients
  let user = await db.getUserById(patientId);
  if (!user && patientPhone) {
    user = await db.getUserByAnyIdentifier(patientPhone);
  }
  if (!user && patientName) {
    user = await db.getUserByAnyIdentifier(patientName);
  }

  // If user is not yet registered, auto-register patient profile seamlessly
  if (!user) {
    try {
      user = await db.registerPatient({
        name: patientName.trim(),
        phone: patientPhone ? patientPhone.trim() : `+1555${Date.now().toString().slice(-7)}`,
        password: 'Patient123!',
        age: patientAge ? parseInt(patientAge, 10) : undefined,
        gender: patientGender || 'Male',
      });
    } catch {
      user = await db.getUserByAnyIdentifier(patientPhone || patientName);
    }
  }

  if (user && user.isDeactivated) {
    return res.status(403).json({ error: 'This account has been deactivated by hospital administration. Please contact support.' });
  }

  try {
    const appointment = await db.bookAppointment({
      patientId: user ? user.id : patientId,
      patientName: patientName || user?.name || '',
      patientPhone: patientPhone || user?.phone || '',
      patientAge: patientAge ? parseInt(patientAge, 10) : user?.age,
      patientGender: patientGender || user?.gender || 'Male',
      doctorId,
      departmentId,
      date,
      timeSlot,
      reasonForVisit: reasonForVisit || 'Specialist Consultation',
    });
    res.status(201).json({ appointment });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Booking failed' });
  }
});

app.post('/api/appointments/:id/checkin', async (req: Request, res: Response) => {
  try {
    const appt = await db.checkInPatient(req.params.id);
    res.json({ appointment: appt });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/appointments/:id/cancel', async (req: Request, res: Response) => {
  const { reason } = req.body;
  try {
    const appt = await db.cancelAppointment(req.params.id, undefined, reason);
    res.json({ appointment: appt });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/appointments/:id/reschedule', async (req: Request, res: Response) => {
  const { newDate, newSlot, callerUserId } = req.body;
  if (!newDate || !newSlot) {
    return res.status(400).json({ error: 'newDate and newSlot are required' });
  }
  try {
    const appt = await db.rescheduleAppointment(req.params.id, callerUserId, newDate, newSlot);
    res.json({ appointment: appt });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// DOCTOR QUEUE ACTIONS API
app.post('/api/queue/call-next', async (req: Request, res: Response) => {
  const { doctorId, callerUserId } = req.body;
  if (!doctorId) return res.status(400).json({ error: 'doctorId is required' });
  try {
    const nextPatient = await db.doctorCallNext(doctorId, callerUserId);
    res.json({ nextPatient, message: nextPatient ? `Called ${nextPatient.patientName} (${nextPatient.tokenNumber})` : 'No patients waiting' });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/queue/start-consultation', async (req: Request, res: Response) => {
  const { appointmentId, callerUserId } = req.body;
  if (!appointmentId) return res.status(400).json({ error: 'appointmentId is required' });
  try {
    const appt = await db.doctorStartConsultation(appointmentId, callerUserId);
    res.json({ appointment: appt, message: `Started consultation for ${appt.patientName} (${appt.tokenNumber})` });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/queue/complete', async (req: Request, res: Response) => {
  const { appointmentId, notes, callerUserId } = req.body;
  if (!appointmentId) return res.status(400).json({ error: 'appointmentId is required' });
  try {
    const appt = await db.completeConsultation(appointmentId, callerUserId, notes);
    res.json({ appointment: appt });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/queue/no-show', async (req: Request, res: Response) => {
  const { appointmentId, callerUserId } = req.body;
  if (!appointmentId) return res.status(400).json({ error: 'appointmentId is required' });
  try {
    const appt = await db.markNoShow(appointmentId, callerUserId);
    res.json({ appointment: appt });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/queue/return-missed', async (req: Request, res: Response) => {
  const { appointmentId, callerUserId } = req.body;
  if (!appointmentId) return res.status(400).json({ error: 'appointmentId is required' });
  try {
    const appt = await db.returnMissedPatient(appointmentId, callerUserId);
    res.json({ appointment: appt });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// SMART SLOT RECOMMENDATIONS API (Supports 24-hour round-the-clock and 30m/1h intervals)
app.get('/api/slots/recommend', async (req: Request, res: Response) => {
  const doctorId = req.query.doctorId as string;
  const date = req.query.date as string;
  const clientDate = req.query.clientDate as string | undefined;
  const clientMinutes = req.query.clientMinutes ? parseInt(req.query.clientMinutes as string, 10) : undefined;
  const interval = req.query.interval ? parseInt(req.query.interval as string, 10) : undefined;
  const roundTheClock = req.query.roundTheClock === 'true' || req.query.is24Hours === 'true';

  if (!doctorId || !date) {
    return res.status(400).json({ error: 'doctorId and date query params required' });
  }
  try {
    const recommendations = await db.getSlotRecommendations(doctorId, date, {
      dateStr: clientDate,
      currentMinutes: clientMinutes,
      interval,
      roundTheClock,
    });
    res.json(recommendations);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/doctors/:id/slots', async (req: Request, res: Response) => {
  const doctorId = req.params.id;
  const date = (req.query.date as string) || new Date().toISOString().split('T')[0];
  const clientDate = req.query.clientDate as string | undefined;
  const clientMinutes = req.query.clientMinutes ? parseInt(req.query.clientMinutes as string, 10) : undefined;
  const interval = req.query.interval ? parseInt(req.query.interval as string, 10) : undefined;
  const roundTheClock = req.query.roundTheClock === 'true' || req.query.is24Hours === 'true';

  try {
    const recommendations = await db.getSlotRecommendations(doctorId, date, {
      dateStr: clientDate,
      currentMinutes: clientMinutes,
      interval,
      roundTheClock,
    });
    res.json(recommendations);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// DOCTOR MONTH CALENDAR AVAILABILITY
app.get('/api/doctors/:id/calendar', async (req: Request, res: Response) => {
  const doctorId = req.params.id;
  const year = parseInt(req.query.year as string, 10) || new Date().getFullYear();
  const month = parseInt(req.query.month as string, 10) || new Date().getMonth() + 1;
  const clientDate = req.query.clientDate as string | undefined;
  const clientMinutes = req.query.clientMinutes ? parseInt(req.query.clientMinutes as string, 10) : undefined;

  try {
    const calendar = await db.getDoctorMonthAvailability(doctorId, year, month, {
      dateStr: clientDate,
      currentMinutes: clientMinutes,
    });
    res.json(calendar);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// PUBLIC APPOINTMENT TRENDS
app.get('/api/public/appointment-trends', async (_req: Request, res: Response) => {
  try {
    const trends = await db.getPublicAppointmentTrends();
    res.json(trends);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// NOTIFICATIONS API
app.get('/api/notifications', async (req: Request, res: Response) => {
  const userId = req.query.userId as string;
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  const notifications = await db.getNotifications(userId);
  res.json({ notifications });
});

app.patch('/api/notifications/:id/read', async (req: Request, res: Response) => {
  await db.markNotificationAsRead(req.params.id);
  res.json({ success: true });
});

app.post('/api/notifications/read-all', async (req: Request, res: Response) => {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  await db.markAllNotificationsAsRead(userId);
  res.json({ success: true });
});

// STATS API
app.get('/api/stats/admin', async (_req: Request, res: Response) => {
  const stats = await db.getAdminStats();
  res.json({ stats });
});

app.get('/api/stats/doctor/:id', async (req: Request, res: Response) => {
  const stats = await db.getDoctorStats(req.params.id);
  res.json({ stats });
});

// START SERVER & VITE INTEGRATION
async function startServer() {
  await db.ensureReady();

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Smart Hospital Queue Server running at http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
});
