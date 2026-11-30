import { Student } from '../models/index.js';
import sequelize from '../utils/db.js';

async function fixStudentWhatsappNumbers() {
  try {
    await sequelize.authenticate();
    console.log('✅ Connected to database successfully.');

    // 1. Locate Umar Farooque (ID 15 / Roll MS-2026-0010)
    const umar = await Student.findOne({
      where: {
        id: 15,
      },
    });

    if (umar) {
      console.log(`\n🔍 Found Umar Farooque:`);
      console.log(`- ID: ${umar.id}`);
      console.log(`- Roll: ${umar.roll_number}`);
      console.log(`- Name: ${umar.full_name}`);
      console.log(`- Current Phone: ${umar.phone_number}`);
      console.log(`- Current WhatsApp: ${umar.whatsapp_number}`);

      if (umar.whatsapp_number !== umar.phone_number) {
        const oldWA = umar.whatsapp_number;
        await umar.update({
          whatsapp_number: umar.phone_number,
        });
        console.log(`✅ Fixed Umar Farooque's WhatsApp number from '${oldWA}' to '${umar.phone_number}'!`);
      } else {
        console.log(`ℹ️ Umar Farooque's WhatsApp number is already matching phone number (${umar.phone_number}).`);
      }
    } else {
      console.warn('⚠️ Student ID 15 not found. Searching by roll number MS-2026-0010 or name...');
      const umarByRoll = await Student.findOne({
        where: { roll_number: 'MS-2026-0010' },
      });
      if (umarByRoll) {
        await umarByRoll.update({ whatsapp_number: umarByRoll.phone_number });
        console.log(`✅ Fixed Umar Farooque (Roll MS-2026-0010) WhatsApp to '${umarByRoll.phone_number}'!`);
      }
    }

    // 2. Scan all students for mismatched or duplicated WhatsApp numbers
    console.log('\n📊 Auditing all students for WhatsApp number discrepancies...');
    const allStudents = await Student.findAll({
      attributes: ['id', 'roll_number', 'full_name', 'phone_number', 'whatsapp_number', 'current_streak'],
    });

    let mismatchCount = 0;
    const phoneUsage = new Map<string, number[]>();

    for (const s of allStudents) {
      const wa = (s.whatsapp_number || '').replace(/\D/g, '');
      if (wa) {
        const existing = phoneUsage.get(wa) || [];
        existing.push(s.id);
        phoneUsage.set(wa, existing);
      }

      if (s.whatsapp_number !== s.phone_number) {
        mismatchCount++;
        console.log(
          `⚠️ Discrepancy: [ID ${s.id}] ${s.roll_number} - ${s.full_name} | Phone: ${s.phone_number} | WA: ${s.whatsapp_number}`
        );
      }
    }

    console.log(`\nFound ${mismatchCount} student(s) whose WhatsApp number differs from their primary phone.`);

    // Check duplicate WhatsApp numbers across different students
    let dupCount = 0;
    for (const [wa, studentIds] of phoneUsage.entries()) {
      if (studentIds.length > 1) {
        dupCount++;
        console.log(`⚠️ WhatsApp Number ${wa} is shared by multiple students: IDs [${studentIds.join(', ')}]`);
      }
    }

    if (dupCount === 0) {
      console.log('✅ No duplicate WhatsApp numbers found across different students.');
    }

    console.log('\n🎉 Audit and repair completed.');
    process.exit(0);
  } catch (err: any) {
    console.error('❌ Error executing script:', err);
    process.exit(1);
  }
}

fixStudentWhatsappNumbers();

