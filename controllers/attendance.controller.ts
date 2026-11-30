import type { Request, Response } from 'express';
import { Op } from 'sequelize';
import { Student, Batch, ClassSession, AttendanceLog, User } from '../models/index.js';

/**
 * Check in a student via Barcode, QR Token, or Roll Number
 */
export const checkInStudent = async (req: Request, res: Response): Promise<void> => {
  try {
    const { identifier, barcode, token, roll_number, student_id, batch_id, scan_method } = req.body;
    const searchTarget = (identifier || barcode || token || roll_number || student_id || '').toString().trim();

    if (!searchTarget) {
      res.status(400).json({ success: false, message: 'Barcode, QR token, or Roll Number is required for check-in.' });
      return;
    }

    // 1. Locate student by QR Token, Roll Number, Username, ID, or legacy barcode
    let student = null;
    student = await Student.findOne({ where: { qr_token: searchTarget } });
    if (!student) {
      student = await Student.findOne({ where: { roll_number: searchTarget.toUpperCase() } });
    }
    if (!student) {
      student = await Student.findOne({ where: { username: searchTarget.toLowerCase() } });
    }
    if (!student && !isNaN(Number(searchTarget)) && Number(searchTarget) > 0) {
      student = await Student.findByPk(Number(searchTarget));
    }
    if (!student) {
      student = await Student.findOne({ where: { barcode_data: searchTarget } });
    }

    if (!student) {
      res.status(404).json({
        success: false,
        message: `No student found matching QR token or Roll Number '${searchTarget}'.`,
      });
      return;
    }

    // 2. Resolve student's active batch
    let batchesArr: any[] = [];
    try {
      if (Array.isArray(student.enrolled_batches)) {
        batchesArr = student.enrolled_batches;
      } else if (typeof student.enrolled_batches === 'string') {
        batchesArr = JSON.parse(student.enrolled_batches || '[]');
      }
    } catch {
      batchesArr = [];
    }

    // Extract all active enrolled batch IDs
    const activeEnrolledBatchIds: number[] = Array.from(
      new Set(
        batchesArr
          .filter((b: any) => b.status === 'ACTIVE' || !b.status)
          .map((b: any) => (typeof b === 'object' ? Number(b.batch_id) : Number(b)))
          .filter((id: number) => !isNaN(id) && id > 0)
      )
    );

    // Fetch all active enrolled batches from DB with instructor
    let enrolledBatchesList: any[] = [];
    if (activeEnrolledBatchIds.length > 0) {
      enrolledBatchesList = await Batch.findAll({
        where: {
          id: { [Op.in]: activeEnrolledBatchIds },
          status: 'ACTIVE',
        },
        include: [
          {
            model: User,
            as: 'instructor',
            attributes: ['id', 'name', 'email'],
          },
        ],
      });
    }

    // Day constants
    const dayMap: { [key: number]: string } = {
      0: 'SUN',
      1: 'MON',
      2: 'TUE',
      3: 'WED',
      4: 'THU',
      5: 'FRI',
      6: 'SAT',
    };
    const dayIndices: { [key: string]: number } = {
      SUN: 0,
      MON: 1,
      TUE: 2,
      WED: 3,
      THU: 4,
      FRI: 5,
      SAT: 6,
    };
    const fullDayNames: { [key: string]: string } = {
      SUN: 'Sunday',
      MON: 'Monday',
      TUE: 'Tuesday',
      WED: 'Wednesday',
      THU: 'Thursday',
      FRI: 'Friday',
      SAT: 'Saturday',
    };

    const todayIndex = new Date().getDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
    const todayDayCode = dayMap[todayIndex];
    const todayFullName = fullDayNames[todayDayCode] || 'Today';

    // Find which of the student's enrolled batches are scheduled for TODAY
    const scheduledTodayBatches = enrolledBatchesList.filter((b: any) => {
      const days = Array.isArray(b.schedule_days) ? b.schedule_days : [];
      return days.includes(todayDayCode);
    });

    let batch: any = null;
    let targetBatchId = batch_id ? Number(batch_id) : null;

    if (targetBatchId) {
      // Admin/scanner requested a specific batch
      batch = enrolledBatchesList.find((b: any) => b.id === targetBatchId) || null;
      if (!batch) {
        batch = await Batch.findByPk(targetBatchId, {
          include: [
            {
              model: User,
              as: 'instructor',
              attributes: ['id', 'name', 'email'],
            },
          ],
        });
      }
    } else {
      // Automatic Batch Resolution:
      if (scheduledTodayBatches.length === 1) {
        // Exact 1 batch scheduled today (e.g. Navkhanda Saturday Ladies on Saturday)
        batch = scheduledTodayBatches[0];
      } else if (scheduledTodayBatches.length > 1) {
        // Multiple batches scheduled today: pick the one not yet checked in today
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

        let unCheckedBatch: any = null;
        for (const candidate of scheduledTodayBatches) {
          const log = await AttendanceLog.findOne({
            where: {
              student_id: student.id,
              batch_id: candidate.id,
              scan_timestamp: { [Op.between]: [startOfToday, endOfToday] },
            },
          });
          if (!log) {
            unCheckedBatch = candidate;
            break;
          }
        }
        batch = unCheckedBatch || scheduledTodayBatches[0];
      } else if (enrolledBatchesList.length > 0) {
        // None of the student's batches are scheduled today.
        // Pick the one with the closest upcoming class day:
        let minDays = 8;
        let closestBatch = enrolledBatchesList[0];
        for (const cand of enrolledBatchesList) {
          const days = Array.isArray(cand.schedule_days) ? cand.schedule_days : [];
          for (const sDay of days) {
            const targetIdx = dayIndices[sDay];
            if (targetIdx !== undefined) {
              let diff = (targetIdx - todayIndex + 7) % 7;
              if (diff === 0) diff = 7;
              if (diff < minDays) {
                minDays = diff;
                closestBatch = cand;
              }
            }
          }
        }
        batch = closestBatch;
      }
    }

    // Fallback if no enrolled batch was resolved
    if (!batch) {
      batch = await Batch.findOne({ where: { status: 'ACTIVE' } });
    }

    if (!batch) {
      res.status(400).json({
        success: false,
        message: `Student '${student.full_name}' is not assigned to any active batch. Please enroll the student in a class first.`,
        student,
      });
      return;
    }

    // 3. Verify if TODAY is a scheduled class day for this student's resolved batch
    const scheduleDays: string[] = Array.isArray(batch.schedule_days)
      ? batch.schedule_days
      : [];

    let isTodayScheduled = scheduleDays.includes(todayDayCode);

    // If student scans on a non-scheduled day, check if they have ANOTHER batch that meets today!
    if (!isTodayScheduled && scheduledTodayBatches.length > 0 && !targetBatchId) {
      batch = scheduledTodayBatches[0];
      isTodayScheduled = true;
    }

    // If still not scheduled today and override is not enabled
    const allowOverride = req.body.allow_off_schedule_override === true;
    if (!isTodayScheduled && scheduleDays.length > 0 && !allowOverride) {
      let minDaysLeft = 8;
      let nextDayCode = scheduleDays[0];

      for (const sDay of scheduleDays) {
        const targetIndex = dayIndices[sDay];
        if (targetIndex !== undefined) {
          let diff = (targetIndex - todayIndex + 7) % 7;
          if (diff === 0) diff = 7;
          if (diff < minDaysLeft) {
            minDaysLeft = diff;
            nextDayCode = sDay;
          }
        }
      }

      const nextDayName = fullDayNames[nextDayCode] || nextDayCode;
      const daysText = minDaysLeft === 1 ? '1 day (Tomorrow)' : `${minDaysLeft} days`;

      res.status(200).json({
        success: false,
        is_wrong_day: true,
        days_left: minDaysLeft,
        next_day_name: nextDayName,
        next_day_code: nextDayCode,
        today_day_name: todayFullName,
        message: `You are not scheduled for class today (${todayFullName}). Your batch '${batch.name}' meets on ${nextDayName} (in ${daysText}).`,
        student,
        batch,
      });
      return;
    }

    // 4. Find or create today's ClassSession for this batch using local date
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    let session = await ClassSession.findOne({
      where: {
        batch_id: batch.id,
        session_date: todayStr,
      },
    });

    if (!session) {
      session = await ClassSession.create({
        batch_id: batch.id,
        session_date: todayStr,
        actual_start_time: new Date(),
        status: 'OPEN',
        summary: {
          total_enrolled: 1,
          present: 0,
          late: 0,
          absent: 0,
        },
      });
    }

    // 5. Check if student already checked in for today in this session or batch
    const existingLog = await AttendanceLog.findOne({
      where: {
        student_id: student.id,
        [Op.or]: [
          { session_id: session.id },
          {
            batch_id: batch.id,
            scan_timestamp: { [Op.between]: [startOfToday, endOfToday] },
          },
        ],
      },
      order: [['scan_timestamp', 'DESC']],
    });

    if (existingLog) {
      // If student was auto-marked ABSENT (e.g. 30 mins after class end) or has an ABSENT log,
      // but attends class and scans their barcode after class:
      if (existingLog.status === 'ABSENT' || existingLog.scan_method === 'AUTO_ABSENT') {
        const method = scan_method || 'QR_CAMERA';
        await existingLog.update({
          status: 'PRESENT',
          scan_timestamp: new Date(),
          scan_method: method,
          scanned_code: searchTarget,
          marked_by: (req as any).user?.id || null,
          notes: `Attended class - Scanned after class end via ${method} (Updated to PRESENT)`,
        });

        // Update student streak
        const nextStreak = (student.current_streak || 0) + 1;
        await student.update({
          current_streak: nextStreak,
        });

        res.json({
          success: true,
          already_checked_in: false,
          updated_from_absent: true,
          message: `Check-in recorded! ${student.full_name} (${student.roll_number}) marked PRESENT in ${batch.name}.`,
          student: {
            ...student.toJSON(),
            current_streak: nextStreak,
          },
          batch,
          attendance_log: existingLog,
        });
        return;
      }

      // If already marked PRESENT / LATE:
      const scanTime = new Date(existingLog.scan_timestamp).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      res.json({
        success: true,
        already_checked_in: true,
        message: `Today's attendance is ALREADY registered for ${student.full_name} (${student.roll_number}) in ${batch.name} at ${scanTime}.`,
        student,
        batch,
        attendance_log: existingLog,
      });
      return;
    }

    // 5. Create new AttendanceLog
    const method = scan_method || 'QR_CAMERA';
    const newLog = await AttendanceLog.create({
      session_id: session.id,
      batch_id: batch.id,
      student_id: student.id,
      scan_timestamp: new Date(),
      status: 'PRESENT',
      scan_method: method,
      scanned_code: searchTarget,
      marked_by: (req as any).user?.id || null,
      notes: `Scanned via ${method}`,
    });

    // 6. Update student streak
    const nextStreak = (student.current_streak || 0) + 1;
    await student.update({
      current_streak: nextStreak,
    });

    res.json({
      success: true,
      already_checked_in: false,
      message: `Check-in recorded! ${student.full_name} (${student.roll_number}) marked PRESENT in ${batch.name}.`,
      student: {
        ...student.toJSON(),
        current_streak: nextStreak,
      },
      batch,
      attendance_log: newLog,
    });
  } catch (error: any) {
    console.error('Error checking in student:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Internal server error while recording attendance.',
    });
  }
};

/**
 * Get attendance logs filterable by Session Date, Batch, and Status
 */
export const getTodayAttendanceLogs = async (req: Request, res: Response): Promise<void> => {
  try {
    const { date, batch_id, status, gender } = req.query;
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const selectedDateStr = (date as string) || todayStr;

    // 1. If batch_id is provided, get batch details to know its schedule_days
    let targetBatch: any = null;
    if (batch_id && batch_id !== 'ALL') {
      targetBatch = await Batch.findByPk(Number(batch_id));
    }

    // 2. Find sessions matching date / batch
    const sessionWhere: any = {};
    if (selectedDateStr !== 'ALL') {
      sessionWhere.session_date = selectedDateStr;
    }
    if (batch_id && batch_id !== 'ALL') {
      sessionWhere.batch_id = Number(batch_id);
    }

    const matchingSessions = await ClassSession.findAll({
      where: sessionWhere,
      attributes: ['id', 'session_date', 'batch_id', 'status'],
    });

    const sessionIds = matchingSessions.map((s) => s.id);

    // Build AttendanceLog where query
    const logWhere: any = {};

    if (selectedDateStr !== 'ALL') {
      const [y, m, d] = selectedDateStr.split('-').map(Number);
      const startWindow = new Date(y, m - 1, d, 0, 0, 0, 0);
      const endWindow = new Date(y, m - 1, d, 23, 59, 59, 999);

      if (sessionIds.length > 0) {
        logWhere[Op.or] = [
          { session_id: { [Op.in]: sessionIds } },
          { scan_timestamp: { [Op.between]: [startWindow, endWindow] } },
        ];
      } else {
        logWhere.scan_timestamp = { [Op.between]: [startWindow, endWindow] };
      }
    }

    if (batch_id && batch_id !== 'ALL') {
      logWhere.batch_id = Number(batch_id);
    }

    if (status && status !== 'ALL') {
      logWhere.status = status;
    }

    const studentWhere: any = {};
    if (gender && gender !== 'ALL') {
      studentWhere.gender = String(gender).toUpperCase().trim();
    }

    const logs = await AttendanceLog.findAll({
      where: logWhere,
      order: [['scan_timestamp', 'DESC'], ['id', 'DESC']],
      limit: selectedDateStr === 'ALL' ? 2000 : 500,
      include: [
        {
          model: Student,
          as: 'student',
          where: Object.keys(studentWhere).length > 0 ? studentWhere : undefined,
          attributes: ['id', 'roll_number', 'username', 'full_name', 'gender', 'phone_number', 'whatsapp_number', 'current_streak'],
        },
        {
          model: Batch,
          as: 'batch',
          attributes: ['id', 'batch_code', 'name', 'timing', 'schedule_days'],
        },
        {
          model: ClassSession,
          as: 'session',
          attributes: ['id', 'session_date', 'status'],
        },
      ],
    });

    // 3. Fetch available session dates FOR THE SELECTED BATCH (or all batches if ALL)
    const sessionDateWhere: any = {};
    if (batch_id && batch_id !== 'ALL') {
      sessionDateWhere.batch_id = Number(batch_id);
    }

    const batchSessions = await ClassSession.findAll({
      where: sessionDateWhere,
      attributes: ['session_date'],
      group: ['session_date'],
      order: [['session_date', 'DESC']],
      limit: 200,
    });

    let availableDates = batchSessions.map((s) => s.session_date);

    // If batch has schedule_days, strictly filter available dates to match those schedule days
    const dayMap: { [key: number]: string } = {
      0: 'SUN',
      1: 'MON',
      2: 'TUE',
      3: 'WED',
      4: 'THU',
      5: 'FRI',
      6: 'SAT',
    };

    if (targetBatch && Array.isArray(targetBatch.schedule_days) && targetBatch.schedule_days.length > 0) {
      const allowedDays = new Set(targetBatch.schedule_days.map((d: string) => d.toUpperCase()));
      availableDates = availableDates.filter((dateStr) => {
        const [y, m, d] = dateStr.split('-').map(Number);
        const dayOfWeek = new Date(y, m - 1, d).getDay();
        const dayCode = dayMap[dayOfWeek];
        return allowedDays.has(dayCode);
      });
    }

    // Sort available dates descending
    availableDates.sort((a, b) => b.localeCompare(a));

    res.json({
      success: true,
      total: logs.length,
      today_date: todayStr,
      selected_date: selectedDateStr,
      selected_batch_id: batch_id || 'ALL',
      batch_schedule_days: targetBatch?.schedule_days || [],
      batch_name: targetBatch?.name || null,
      available_dates: availableDates,
      logs,
    });
  } catch (error: any) {
    console.error('Error fetching attendance logs:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

/**
 * Save manual bulk attendance for a batch session (Supports today or selected date)
 */
export const saveBulkAttendance = async (req: Request, res: Response): Promise<void> => {
  try {
    const { batch_id, records, date } = req.body;

    if (!batch_id || !Array.isArray(records)) {
      res.status(400).json({
        success: false,
        message: 'batch_id and records array are required for manual attendance.',
      });
      return;
    }

    const batch = await Batch.findByPk(Number(batch_id));
    if (!batch) {
      res.status(404).json({
        success: false,
        message: `Batch with ID ${batch_id} not found.`,
      });
      return;
    }

    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const targetDate = (date && typeof date === 'string' && date.trim() && date !== 'ALL') ? date.trim() : todayStr;

    const [y, m, d] = targetDate.split('-').map(Number);
    const sessionDateObj = new Date(y, m - 1, d, 12, 0, 0);

    let session = await ClassSession.findOne({
      where: {
        batch_id: batch.id,
        session_date: targetDate,
      },
    });

    if (!session) {
      session = await ClassSession.create({
        batch_id: batch.id,
        session_date: targetDate,
        actual_start_time: sessionDateObj,
        status: 'OPEN',
        summary: {
          total_enrolled: records.length,
          present: 0,
          late: 0,
          absent: 0,
        },
      });
    }

    const markedBy = (req as any).user?.id || null;

    for (const rec of records) {
      const studentId = Number(rec.student_id);
      if (!studentId || isNaN(studentId)) continue;

      const status: 'PRESENT' | 'ABSENT' | 'LATE' | 'EXCUSED' =
        ['PRESENT', 'ABSENT', 'LATE', 'EXCUSED'].includes(rec.status) ? rec.status : 'PRESENT';

      const existingLog = await AttendanceLog.findOne({
        where: {
          session_id: session.id,
          student_id: studentId,
        },
      });

      if (existingLog) {
        await existingLog.update({
          status,
          scan_method: 'MANUAL_OVERRIDE',
          marked_by: markedBy,
          notes: status === 'PRESENT' ? 'Attended class - Marked present in register' : 'Marked absent in register',
        });
      } else {
        await AttendanceLog.create({
          session_id: session.id,
          batch_id: batch.id,
          student_id: studentId,
          scan_timestamp: sessionDateObj,
          status,
          scan_method: 'MANUAL_OVERRIDE',
          scanned_code: status === 'PRESENT' ? 'MANUAL_ATTENDANCE' : null,
          marked_by: markedBy,
          notes: status === 'PRESENT' ? 'Attended class - Marked present in register' : 'Marked absent in register',
        });
      }

      // Recalculate streak for this student accurately
      const student = await Student.findByPk(studentId);
      if (student) {
        const studentLogs = await AttendanceLog.findAll({
          where: { student_id: student.id },
          order: [['scan_timestamp', 'DESC']],
        });

        let streak = 0;
        for (const sLog of studentLogs) {
          if (sLog.status === 'PRESENT' || sLog.status === 'LATE') {
            streak++;
          } else if (sLog.status === 'ABSENT') {
            break;
          }
        }
        await student.update({ current_streak: streak });
      }
    }

    // Update Session Summary
    const allLogs = await AttendanceLog.findAll({
      where: { session_id: session.id },
    });

    const presentCount = allLogs.filter((l) => l.status === 'PRESENT').length;
    const lateCount = allLogs.filter((l) => l.status === 'LATE').length;
    const absentCount = allLogs.filter((l) => l.status === 'ABSENT').length;

    const summary = {
      total_enrolled: records.length,
      present: presentCount,
      late: lateCount,
      absent: absentCount,
    };
    await session.update({ summary });

    res.json({
      success: true,
      message: `Attendance recorded successfully for '${batch.name}' on ${targetDate}. (${presentCount} Present, ${absentCount} Absent)`,
      summary,
      total_updated: records.length,
      session_id: session.id,
      date: targetDate,
    });
  } catch (error: any) {
    console.error('Error saving bulk attendance:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Internal server error while saving manual attendance.',
    });
  }
};

/**
 * Update attendance status for a student (e.g. from ABSENT to PRESENT) or mark a date manually
 */
export const updateAttendanceStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const { log_id, student_id, session_id, date, batch_id, status, notes } = req.body;

    if (!status) {
      res.status(400).json({ success: false, message: 'Status is required (PRESENT, ABSENT, LATE, EXCUSED).' });
      return;
    }

    let log: any = null;

    if (log_id) {
      log = await AttendanceLog.findByPk(Number(log_id), {
        include: [
          { model: Student, as: 'student' },
          { model: Batch, as: 'batch' },
          { model: ClassSession, as: 'session' },
        ],
      });
    }

    // If log not found by log_id or log_id not provided, try locating by student_id & session/date
    if (!log && student_id) {
      const student = await Student.findByPk(Number(student_id));
      if (!student) {
        res.status(404).json({ success: false, message: 'Student not found.' });
        return;
      }

      if (session_id) {
        log = await AttendanceLog.findOne({
          where: { student_id: Number(student_id), session_id: Number(session_id) },
          include: [
            { model: Student, as: 'student' },
            { model: Batch, as: 'batch' },
            { model: ClassSession, as: 'session' },
          ],
        });
      } else if (date) {
        const [y, m, d] = date.split('-').map(Number);
        const startWindow = new Date(y, m - 1, d, 0, 0, 0, 0);
        const endWindow = new Date(y, m - 1, d, 23, 59, 59, 999);

        log = await AttendanceLog.findOne({
          where: {
            student_id: Number(student_id),
            scan_timestamp: { [Op.between]: [startWindow, endWindow] },
          },
          include: [
            { model: Student, as: 'student' },
            { model: Batch, as: 'batch' },
            { model: ClassSession, as: 'session' },
          ],
        });
      }

      // If still no log found, create one!
      if (!log) {
        const targetDate = date || new Date().toISOString().split('T')[0];
        let targetBatchId = batch_id;
        if (!targetBatchId && Array.isArray(student.enrolled_batches) && student.enrolled_batches.length > 0) {
          targetBatchId = student.enrolled_batches[0]?.batch_id || student.enrolled_batches[0];
        }

        // Find or create session
        let session = null;
        if (targetBatchId) {
          session = await ClassSession.findOne({
            where: { batch_id: Number(targetBatchId), session_date: targetDate },
          });
          if (!session) {
            session = await ClassSession.create({
              batch_id: Number(targetBatchId),
              session_date: targetDate,
              actual_start_time: new Date(),
              status: 'OPEN',
            });
          }
        }

        const [y, m, d] = targetDate.split('-').map(Number);
        const scanTimestamp = new Date(y, m - 1, d, 12, 0, 0);

        log = await AttendanceLog.create({
          session_id: session?.id || null,
          batch_id: targetBatchId ? Number(targetBatchId) : null,
          student_id: student.id,
          scan_timestamp: scanTimestamp,
          status: status,
          scan_method: 'MANUAL_OVERRIDE',
          marked_by: (req as any).user?.id || null,
          notes: notes || `Manually marked as ${status} by admin`,
        });
      }
    }

    if (!log) {
      res.status(404).json({ success: false, message: 'Attendance record could not be found or created.' });
      return;
    }

    const previousStatus = log.status;
    const oldStudentId = log.student_id;

    await log.update({
      status: status,
      scan_method: 'MANUAL_OVERRIDE',
      marked_by: (req as any).user?.id || null,
      notes: notes || `Status updated from ${previousStatus} to ${status} by admin`,
    });

    // Recalculate student streak based on their actual attendance logs
    const student = await Student.findByPk(oldStudentId);
    if (student) {
      const allStudentLogs = await AttendanceLog.findAll({
        where: { student_id: student.id },
        order: [['scan_timestamp', 'DESC']],
      });

      // Calculate streak: consecutive PRESENT / LATE from most recent back
      let calculatedStreak = 0;
      for (const stLog of allStudentLogs) {
        if (stLog.status === 'PRESENT' || stLog.status === 'LATE') {
          calculatedStreak++;
        } else if (stLog.status === 'ABSENT') {
          break;
        }
      }

      await student.update({
        current_streak: calculatedStreak,
      });
    }

    res.json({
      success: true,
      message: `Attendance updated to ${status} successfully!`,
      log,
      student_streak: student?.current_streak,
    });
  } catch (error: any) {
    console.error('Error updating attendance status:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error updating attendance.' });
  }
};

/**
 * Revert all unscanned (mistakenly marked bulk present) students to ABSENT for a date & batch
 * Keeps only students who were physically scanned via QR_CAMERA or BARCODE_USB (with non-null scanned_code)
 */
export const revertUnscannedAttendance = async (req: Request, res: Response): Promise<void> => {
  try {
    const { batch_id, date } = req.body;
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    
    // Target date is strictly the specified date (e.g. today)
    const targetDate = (date && date !== 'ALL' && typeof date === 'string') ? date : todayStr;

    const [y, m, d] = targetDate.split('-').map(Number);
    const startWindow = new Date(y, m - 1, d, 0, 0, 0, 0);
    const endWindow = new Date(y, m - 1, d, 23, 59, 59, 999);

    // 1. Locate strictly the session(s) for THIS EXACT DATE
    const sessionWhere: any = {
      session_date: targetDate,
    };
    if (batch_id && batch_id !== 'ALL') {
      sessionWhere.batch_id = Number(batch_id);
    }

    const sessions = await ClassSession.findAll({ where: sessionWhere });
    const sessionIds = sessions.map((s) => s.id);

    // 2. Strict log filter: MUST be within startWindow and endWindow (THIS DATE ONLY)
    const logWhere: any = {
      scan_timestamp: { [Op.between]: [startWindow, endWindow] },
    };
    if (sessionIds.length > 0) {
      logWhere.session_id = { [Op.in]: sessionIds };
    }
    if (batch_id && batch_id !== 'ALL') {
      logWhere.batch_id = Number(batch_id);
    }

    const allLogs = await AttendanceLog.findAll({
      where: logWhere,
      include: [
        {
          model: Student,
          as: 'student',
          attributes: ['id', 'roll_number', 'full_name', 'current_streak'],
        },
      ],
    });

    const keptScanned: any[] = [];
    const revertedAbsent: any[] = [];

    for (const log of allLogs) {
      // Check if this student actually scanned their barcode/QR/Roll code
      const isAuthenticScan =
        log.scanned_code !== null &&
        log.scanned_code !== undefined &&
        String(log.scanned_code).trim() !== '' &&
        log.scanned_code !== 'null';

      if (isAuthenticScan) {
        // Restore/keep as PRESENT
        await log.update({
          status: 'PRESENT',
          scan_method: log.scan_method === 'MANUAL_OVERRIDE' ? 'BARCODE_USB' : log.scan_method,
          notes: 'Attended class - Verified scanned barcode',
        });

        // Ensure streak is updated
        const student = await Student.findByPk(log.student_id);
        if (student) {
          const studentLogs = await AttendanceLog.findAll({
            where: { student_id: student.id },
            order: [['scan_timestamp', 'DESC']],
          });

          let streak = 0;
          for (const sLog of studentLogs) {
            if (sLog.status === 'PRESENT' || sLog.status === 'LATE') {
              streak++;
            } else if (sLog.status === 'ABSENT') {
              break;
            }
          }
          await student.update({ current_streak: streak });
        }

        keptScanned.push({
          id: log.id,
          student_id: log.student_id,
          name: (log as any).student?.full_name || `Student #${log.student_id}`,
          roll_number: (log as any).student?.roll_number || log.scanned_code,
          scan_time: log.scan_timestamp,
          scan_method: log.scan_method,
        });
      } else {
        // This was added by mistake via bulk/manual all present -> revert to ABSENT
        await log.update({
          status: 'ABSENT',
          notes: 'Reverted to ABSENT (mistaken bulk present cleared - not scanned)',
        });

        // Recalculate streak for this student
        const student = await Student.findByPk(log.student_id);
        if (student) {
          const studentLogs = await AttendanceLog.findAll({
            where: { student_id: student.id },
            order: [['scan_timestamp', 'DESC']],
          });

          let streak = 0;
          for (const sLog of studentLogs) {
            if (sLog.status === 'PRESENT' || sLog.status === 'LATE') {
              streak++;
            } else if (sLog.status === 'ABSENT') {
              break;
            }
          }
          await student.update({ current_streak: streak });
        }

        revertedAbsent.push({
          id: log.id,
          student_id: log.student_id,
          name: (log as any).student?.full_name || `Student #${log.student_id}`,
          roll_number: (log as any).student?.roll_number,
        });
      }
    }

    // Update session summaries
    for (const session of sessions) {
      const sLogs = await AttendanceLog.findAll({ where: { session_id: session.id } });
      const presentCount = sLogs.filter((l) => l.status === 'PRESENT').length;
      const lateCount = sLogs.filter((l) => l.status === 'LATE').length;
      const absentCount = sLogs.filter((l) => l.status === 'ABSENT').length;

      await session.update({
        summary: {
          total_enrolled: sLogs.length,
          present: presentCount,
          late: lateCount,
          absent: absentCount,
        },
      });
    }

    res.json({
      success: true,
      message: `Attendance cleaned successfully! Retained ${keptScanned.length} physically scanned students as PRESENT, and reverted ${revertedAbsent.length} unscanned students to ABSENT.`,
      total_scanned_retained: keptScanned.length,
      total_reverted_to_absent: revertedAbsent.length,
      date: targetDate,
      kept_scanned_students: keptScanned,
      reverted_students: revertedAbsent,
    });
  } catch (error: any) {
    console.error('Error reverting unscanned attendance:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to revert attendance.' });
  }
};

/**
 * Delete all attendance logs for a specific batch on a specific date (e.g. accidental bulk attendance)
 * And restore current_streak for all affected students
 */
export const deleteBatchAttendanceLogs = async (req: Request, res: Response): Promise<void> => {
  try {
    const { batch_id, batch_code, date } = req.body;
    if (!batch_id && !batch_code) {
      res.status(400).json({ success: false, message: 'batch_id or batch_code is required.' });
      return;
    }

    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const targetDate = (date && typeof date === 'string') ? date : todayStr;

    let targetBatch: any = null;
    if (batch_id && batch_id !== 'ALL') {
      targetBatch = await Batch.findByPk(Number(batch_id));
    }
    if (!targetBatch && batch_code) {
      targetBatch = await Batch.findOne({ where: { batch_code } });
    }

    if (!targetBatch) {
      res.status(404).json({ success: false, message: 'Batch not found.' });
      return;
    }

    const [y, m, d] = targetDate.split('-').map(Number);
    const startWindow = new Date(y, m - 1, d, 0, 0, 0, 0);
    const endWindow = new Date(y, m - 1, d, 23, 59, 59, 999);

    // 1. Find all logs for this batch on target date
    const logs = await AttendanceLog.findAll({
      where: {
        batch_id: targetBatch.id,
        scan_timestamp: { [Op.between]: [startWindow, endWindow] },
      },
    });

    const affectedStudentIds = Array.from(new Set(logs.map((l) => l.student_id)));

    // 2. Delete the logs
    const deletedCount = await AttendanceLog.destroy({
      where: {
        batch_id: targetBatch.id,
        scan_timestamp: { [Op.between]: [startWindow, endWindow] },
      },
    });

    // 3. Delete any class session for this batch on this date
    await ClassSession.destroy({
      where: {
        batch_id: targetBatch.id,
        session_date: targetDate,
      },
    });

    // 4. Recalculate streaks for each affected student based on their remaining logs
    for (const studentId of affectedStudentIds) {
      const studentLogs = await AttendanceLog.findAll({
        where: { student_id: studentId },
        order: [['scan_timestamp', 'DESC']],
      });

      let streak = 0;
      for (const sLog of studentLogs) {
        if (sLog.status === 'PRESENT' || sLog.status === 'LATE') {
          streak++;
        } else if (sLog.status === 'ABSENT') {
          break;
        }
      }

      await Student.update(
        { current_streak: streak },
        { where: { id: studentId } }
      );
    }

    res.status(200).json({
      success: true,
      message: `Successfully deleted ${deletedCount} attendance logs for batch '${targetBatch.name}' on ${targetDate}. Restored streaks for ${affectedStudentIds.length} students.`,
      deletedCount,
      affectedStudentsCount: affectedStudentIds.length,
    });
  } catch (error: any) {
    console.error('deleteBatchAttendanceLogs error:', error);
    res.status(500).json({ success: false, message: 'Failed to delete batch attendance logs', error: error.message });
  }
};