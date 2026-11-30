import { sequelize, AttendanceLog, ClassSession, Batch, Student } from '../models/index.js';
import { Op } from 'sequelize';

async function run() {
  try {
    console.log('Connecting to database...');
    await sequelize.authenticate();
    console.log('Database connected.');

    const targetDate = '2026-11-30';
    const batchCode = 'MS-2026-NSL-03';

    const batch = await Batch.findOne({ where: { batch_code: batchCode } });
    if (!batch) {
      console.error(`Batch ${batchCode} not found!`);
      process.exit(1);
    }

    console.log(`Found batch: ${batch.name} (ID: ${batch.id})`);

    const [y, m, d] = targetDate.split('-').map(Number);
    const startWindow = new Date(y, m - 1, d, 0, 0, 0, 0);
    const endWindow = new Date(y, m - 1, d, 23, 59, 59, 999);

    const logs = await AttendanceLog.findAll({
      where: {
        batch_id: batch.id,
        scan_timestamp: { [Op.between]: [startWindow, endWindow] },
      },
    });

    console.log(`Found ${logs.length} logs for ${batch.name} on ${targetDate}.`);

    const affectedStudentIds = Array.from(new Set(logs.map((l) => l.student_id)));

    const deleted = await AttendanceLog.destroy({
      where: {
        batch_id: batch.id,
        scan_timestamp: { [Op.between]: [startWindow, endWindow] },
      },
    });

    console.log(`Deleted ${deleted} attendance logs.`);

    const deletedSessions = await ClassSession.destroy({
      where: {
        batch_id: batch.id,
        session_date: targetDate,
      },
    });
    console.log(`Deleted ${deletedSessions} class sessions.`);

    console.log(`Recalculating streaks for ${affectedStudentIds.length} students...`);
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

    console.log('✅ Successfully cleaned up Navkhanda logs and restored all student streaks!');
    process.exit(0);
  } catch (err) {
    console.error('Error during cleanup:', err);
    process.exit(1);
  }
}

run();
