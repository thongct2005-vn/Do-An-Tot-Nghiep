/**
 * Script tạo PostgreSQL sequence cho mã biến động Ví trả sau (`postpaid_entries.id`)
 * đồng bộ cấu hình với `transaction_ref_seq` của bảng `transactions`:
 *   - Kiểu dữ liệu: bigint
 *   - Bắt đầu từ : 100000000000 (12 chữ số)
 *   - Bước nhảy   : 1, NO CYCLE
 *
 * Cách chạy:
 *   node scripts/create_postpaid_entry_sequence.js --dry-run   # Kiểm tra trước, không ghi DB
 *   node scripts/create_postpaid_entry_sequence.js             # Tạo sequence trong DB
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const defaultPool = require("../src/config/database");

const SEQUENCE_SCHEMA = "public";
const SEQUENCE_NAME = "postpaid_entry_ref_seq";
const SEQUENCE_FULL_NAME = `${SEQUENCE_SCHEMA}.${SEQUENCE_NAME}`;
const REFERENCE_SEQUENCE_NAME = "transaction_ref_seq";
const START_VALUE = "100000000000";

const CREATE_SEQUENCE_SQL = `
CREATE SEQUENCE IF NOT EXISTS ${SEQUENCE_FULL_NAME}
  AS bigint
  INCREMENT BY 1
  MINVALUE 1
  NO MAXVALUE
  START WITH ${START_VALUE}
  CACHE 1
  NO CYCLE;
`.trim();

async function fetchSequenceMetadata(client, sequenceNames) {
  const res = await client.query(
    `SELECT
       schemaname,
       sequencename,
       data_type,
       start_value::text AS start_value,
       increment_by::text AS increment_by,
       min_value::text AS min_value,
       max_value::text AS max_value,
       cycle,
       last_value::text AS last_value
     FROM pg_sequences
    WHERE schemaname = $1
      AND sequencename = ANY($2::text[])
    ORDER BY sequencename ASC`,
    [SEQUENCE_SCHEMA, sequenceNames],
  );
  return res.rows;
}

async function createPostpaidEntrySequence(dbPool = defaultPool, { dryRun = false } = {}) {
  const client = await dbPool.connect();
  try {
    const beforeRows = await fetchSequenceMetadata(client, [
      REFERENCE_SEQUENCE_NAME,
      SEQUENCE_NAME,
    ]);
    const txSeq = beforeRows.find((r) => r.sequencename === REFERENCE_SEQUENCE_NAME) || null;
    const existingSeq = beforeRows.find((r) => r.sequencename === SEQUENCE_NAME) || null;

    if (dryRun) {
      console.log("[DRY-RUN] Câu lệnh DDL dự kiến thực thi:");
      console.log(CREATE_SEQUENCE_SQL);
      console.log("[DRY-RUN] Trạng thái sequence hiện tại trong pg_sequences:");
      if (beforeRows.length > 0) {
        console.table(beforeRows);
      } else {
        console.log("  (Chưa có sequence nào khớp trong schema public)");
      }
      return {
        dryRun: true,
        alreadyExists: Boolean(existingSeq),
        referenceSequence: txSeq,
        sequence: existingSeq,
      };
    }

    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(CREATE_SEQUENCE_SQL);
    await client.query("COMMIT");

    const afterRows = await fetchSequenceMetadata(client, [
      REFERENCE_SEQUENCE_NAME,
      SEQUENCE_NAME,
    ]);
    const createdSeq = afterRows.find((r) => r.sequencename === SEQUENCE_NAME);

    if (!createdSeq) {
      throw new Error(`Không tìm thấy sequence ${SEQUENCE_FULL_NAME} sau khi tạo`);
    }
    if (
      createdSeq.data_type !== "bigint" ||
      createdSeq.increment_by !== "1" ||
      createdSeq.cycle !== false
    ) {
      throw new Error(
        `Sequence ${SEQUENCE_FULL_NAME} có cấu hình không khớp chuẩn (${JSON.stringify(createdSeq)})`,
      );
    }

    console.log(
      existingSeq
        ? `Sequence ${SEQUENCE_FULL_NAME} đã tồn tại (giữ nguyên an toàn).`
        : `Đã tạo sequence ${SEQUENCE_FULL_NAME} thành công.`,
    );
    console.table(afterRows);

    return {
      dryRun: false,
      alreadyExists: Boolean(existingSeq),
      referenceSequence: afterRows.find((r) => r.sequencename === REFERENCE_SEQUENCE_NAME) || null,
      sequence: createdSeq,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  const dryRun = process.argv.includes("--dry-run");
  createPostpaidEntrySequence(defaultPool, { dryRun })
    .then(async () => {
      await defaultPool.end();
    })
    .catch(async (err) => {
      console.error("Tạo sequence mã biến động Ví trả sau thất bại:", err);
      await defaultPool.end().catch(() => {});
      process.exit(1);
    });
}

module.exports = {
  SEQUENCE_SCHEMA,
  SEQUENCE_NAME,
  SEQUENCE_FULL_NAME,
  REFERENCE_SEQUENCE_NAME,
  START_VALUE,
  CREATE_SEQUENCE_SQL,
  createPostpaidEntrySequence,
};

