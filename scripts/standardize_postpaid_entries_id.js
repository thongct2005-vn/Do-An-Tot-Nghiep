/**
 * Script chuẩn hóa cột `id` và dữ liệu `id` bảng `public.postpaid_entries`
 * theo chuẩn của bảng `transactions`:
 *   1. Đổi cột `id` từ `uuid` sang `varchar(100) NOT NULL`
 *      với `DEFAULT (nextval('public.postpaid_entry_ref_seq'::regclass))::character varying`
 *   2. Chuẩn hóa toàn bộ dòng có `id` chưa phải mã số 12+ chữ số (`^[1-9][0-9]{11,17}$`)
 *      theo thứ tự thời gian (`created_at ASC, id ASC`) bằng `nextval('public.postpaid_entry_ref_seq')`
 *   3. Đồng bộ lại sequence để mọi bản ghi mới tiếp nối không trùng lặp
 *
 * Yêu cầu chạy trước:
 *   node scripts/create_postpaid_entry_sequence.js
 *
 * Cách chạy:
 *   node scripts/standardize_postpaid_entries_id.js --dry-run   # Xem trước kế hoạch, không sửa DB
 *   node scripts/standardize_postpaid_entries_id.js             # Thực thi chuyển đổi và chuẩn hóa
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const defaultPool = require("../src/config/database");

const TABLE_SCHEMA = "public";
const TABLE_NAME = "postpaid_entries";
const TABLE_FULL_NAME = `${TABLE_SCHEMA}.${TABLE_NAME}`;
const SEQUENCE_NAME = "postpaid_entry_ref_seq";
const SEQUENCE_FULL_NAME = `${TABLE_SCHEMA}.${SEQUENCE_NAME}`;
const SEQUENCE_START_STR = "100000000000";
const STANDARD_ID_REGEX = "^[1-9][0-9]{11,17}$";

async function fetchColumnMetadata(client, tableName, columnName = "id") {
  const res = await client.query(
    `SELECT
       table_schema,
       table_name,
       column_name,
       data_type,
       udt_name,
       character_maximum_length,
       is_nullable,
       column_default
     FROM information_schema.columns
    WHERE table_schema = $1
      AND table_name = $2
      AND column_name = $3`,
    [TABLE_SCHEMA, tableName, columnName],
  );
  return res.rows[0] || null;
}

async function fetchReferencingForeignKeys(client) {
  const res = await client.query(
    `SELECT
       conrelid::regclass::text AS referencing_table,
       conname,
       pg_get_constraintdef(oid) AS constraint_def
     FROM pg_constraint
    WHERE confrelid = $1::regclass
      AND contype = 'f'`,
    [TABLE_FULL_NAME],
  );
  return res.rows;
}

async function fetchEntryStats(client) {
  const res = await client.query(
    `SELECT
       COUNT(*)::int AS total_rows,
       COUNT(*) FILTER (WHERE id::text ~ $1)::int AS valid_rows,
       COUNT(*) FILTER (WHERE id::text !~ $1)::int AS non_standard_rows,
       MAX(CASE WHEN id::text ~ $1 THEN id::text::bigint ELSE NULL END)::text AS max_valid_id
     FROM ${TABLE_FULL_NAME}`,
    [STANDARD_ID_REGEX],
  );
  return res.rows[0];
}

async function fetchSequenceState(client) {
  const res = await client.query(
    `SELECT last_value::text AS last_value, is_called FROM ${SEQUENCE_FULL_NAME}`,
  );
  return res.rows[0];
}

async function ensurePrerequisites(client) {
  const regRes = await client.query(
    `SELECT
       to_regclass($1)::text AS table_regclass,
       to_regclass($2)::text AS sequence_regclass`,
    [TABLE_FULL_NAME, SEQUENCE_FULL_NAME],
  );
  const { table_regclass: tableReg, sequence_regclass: seqReg } = regRes.rows[0];

  if (!tableReg) {
    throw new Error(`Không tìm thấy bảng ${TABLE_FULL_NAME}`);
  }
  if (!seqReg) {
    throw new Error(
      `Chưa có sequence ${SEQUENCE_FULL_NAME}. Vui lòng chạy "node scripts/create_postpaid_entry_sequence.js" trước.`,
    );
  }

  const fkRefs = await fetchReferencingForeignKeys(client);
  if (fkRefs.length > 0) {
    throw new Error(
      `Từ chối sửa id vì có khóa ngoại đang tham chiếu tới ${TABLE_FULL_NAME}: ${JSON.stringify(fkRefs)}`,
    );
  }
}

async function standardizePostpaidEntriesId(dbPool = defaultPool, { dryRun = false } = {}) {
  const client = await dbPool.connect();
  try {
    await ensurePrerequisites(client);

    const beforeCol = await fetchColumnMetadata(client, TABLE_NAME, "id");
    const txCol = await fetchColumnMetadata(client, "transactions", "id");
    const beforeStats = await fetchEntryStats(client);
    const beforeSeq = await fetchSequenceState(client);

    if (dryRun) {
      const hasValidRows = beforeStats.valid_rows > 0;
      const baseFloor = hasValidRows
        ? BigInt(beforeStats.max_valid_id)
        : BigInt(SEQUENCE_START_STR) - 1n;
      const seqCurrent = beforeSeq.is_called
        ? BigInt(beforeSeq.last_value)
        : BigInt(beforeSeq.last_value) - 1n;
      const nextStart = (hasValidRows && seqCurrent > baseFloor ? seqCurrent : baseFloor) + 1n;

      const previewRes = await client.query(
        `WITH targets AS (
           SELECT
             id::text AS old_id,
             action,
             tx_id,
             created_at,
             ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS seq_offset
           FROM ${TABLE_FULL_NAME}
          WHERE id::text !~ $1
        )
        SELECT
          old_id,
          ($2::bigint + seq_offset - 1)::text AS projected_new_id,
          action,
          tx_id,
          created_at
        FROM targets
        ORDER BY seq_offset ASC
        LIMIT 20`,
        [STANDARD_ID_REGEX, nextStart.toString()],
      );

      console.log("[DRY-RUN] So sánh metadata cột id hiện tại (postpaid_entries vs transactions):");
      console.table([beforeCol, txCol].filter(Boolean));
      console.log("[DRY-RUN] Thống kê dữ liệu postpaid_entries & sequence:");
      console.table([
        {
          total_rows: beforeStats.total_rows,
          valid_rows: beforeStats.valid_rows,
          non_standard_rows: beforeStats.non_standard_rows,
          max_valid_id: beforeStats.max_valid_id,
          seq_last_value: beforeSeq.last_value,
          seq_is_called: beforeSeq.is_called,
        },
      ]);
      if (previewRes.rows.length > 0) {
        console.log("[DRY-RUN] Mẫu tối đa 20 dòng đầu tiên sẽ được cấp id mới (theo created_at ASC, id ASC):");
        console.table(previewRes.rows);
      } else {
        console.log("[DRY-RUN] Không có dòng nào cần cấp lại id.");
      }

      return {
        dryRun: true,
        columnBefore: beforeCol,
        statsBefore: beforeStats,
        sequenceBefore: beforeSeq,
        samplePreview: previewRes.rows,
      };
    }

    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query("SET LOCAL statement_timeout = 0");
    await client.query(`LOCK TABLE ${TABLE_FULL_NAME} IN ACCESS EXCLUSIVE MODE`);

    // Đọc lại bên trong ACCESS EXCLUSIVE LOCK để đảm bảo nhất quán tuyệt đối
    const lockedCol = await fetchColumnMetadata(client, TABLE_NAME, "id");
    const lockedStats = await fetchEntryStats(client);

    const needsTypeAlter =
      !lockedCol ||
      lockedCol.udt_name !== "varchar" ||
      Number(lockedCol.character_maximum_length) !== 100;

    if (needsTypeAlter) {
      if (lockedCol?.column_default) {
        await client.query(`ALTER TABLE ${TABLE_FULL_NAME} ALTER COLUMN id DROP DEFAULT`);
      }
      await client.query(
        `ALTER TABLE ${TABLE_FULL_NAME} ALTER COLUMN id TYPE varchar(100) USING id::text`,
      );
    }

    await client.query(`
      ALTER TABLE ${TABLE_FULL_NAME}
        ALTER COLUMN id SET NOT NULL,
        ALTER COLUMN id SET DEFAULT (nextval('${SEQUENCE_FULL_NAME}'::regclass))::character varying
    `);

    let updatedRows = [];
    if (lockedStats.non_standard_rows > 0) {
      if (lockedStats.valid_rows === 0) {
        // Chưa có dòng chuẩn nào: đặt sequence bắt đầu cấp lại đúng từ 100000000000
        await client.query(`SELECT setval($1::regclass, $2::bigint, false)`, [
          SEQUENCE_FULL_NAME,
          SEQUENCE_START_STR,
        ]);
      } else {
        // Đã có một số dòng chuẩn: đảm bảo sequence luôn lớn hơn max(id hợp lệ) và last_value hiện tại
        await client.query(
          `SELECT setval(
             $1::regclass,
             GREATEST(
               $2::bigint,
               CASE
                 WHEN is_called THEN last_value
                 ELSE (last_value - 1)
               END
             ),
             true
           )
           FROM ${SEQUENCE_FULL_NAME}`,
          [SEQUENCE_FULL_NAME, lockedStats.max_valid_id],
        );
      }

      const updateRes = await client.query(
        `WITH sorted_targets AS MATERIALIZED (
           SELECT id AS old_id
             FROM ${TABLE_FULL_NAME}
            WHERE id !~ $1
            ORDER BY created_at ASC, id COLLATE "C" ASC
         ),
         numbered_targets AS (
           SELECT
             old_id,
             (nextval('${SEQUENCE_FULL_NAME}'::regclass))::varchar(100) AS new_id
           FROM sorted_targets
         )
         UPDATE ${TABLE_FULL_NAME} AS pe
            SET id = nt.new_id
           FROM numbered_targets AS nt
          WHERE pe.id = nt.old_id
         RETURNING nt.old_id, pe.id AS new_id, pe.action, pe.tx_id, pe.created_at`,
        [STANDARD_ID_REGEX],
      );
      updatedRows = updateRes.rows;
    }

    const afterStats = await fetchEntryStats(client);
    if (afterStats.non_standard_rows !== 0) {
      throw new Error(
        `Còn ${afterStats.non_standard_rows} dòng chưa đạt chuẩn sau khi chuẩn hóa`,
      );
    }

    if (afterStats.valid_rows > 0 && afterStats.max_valid_id) {
      const seqAfterUpdate = await fetchSequenceState(client);
      if (
        !seqAfterUpdate.is_called ||
        BigInt(seqAfterUpdate.last_value) < BigInt(afterStats.max_valid_id)
      ) {
        await client.query(`SELECT setval($1::regclass, $2::bigint, true)`, [
          SEQUENCE_FULL_NAME,
          afterStats.max_valid_id,
        ]);
      }
    }

    await client.query("COMMIT");
    await client.query(`ANALYZE ${TABLE_FULL_NAME}`);

    const afterCol = await fetchColumnMetadata(client, TABLE_NAME, "id");
    const afterSeq = await fetchSequenceState(client);

    console.log(`Chuẩn hóa ${TABLE_FULL_NAME}.id hoàn tất.`);
    console.table([afterCol, txCol].filter(Boolean));
    console.table([
      {
        total_rows: afterStats.total_rows,
        updated_rows: updatedRows.length,
        valid_rows: afterStats.valid_rows,
        remaining_non_standard: afterStats.non_standard_rows,
        max_id: afterStats.max_valid_id,
        seq_last_value: afterSeq.last_value,
        seq_is_called: afterSeq.is_called,
      },
    ]);

    if (updatedRows.length > 0) {
      const sample =
        updatedRows.length <= 10
          ? updatedRows
          : [...updatedRows.slice(0, 5), ...updatedRows.slice(-5)];
      console.log("Mẫu ánh xạ id cũ -> id mới:");
      console.table(sample);
    }

    return {
      dryRun: false,
      alteredType: needsTypeAlter,
      updatedCount: updatedRows.length,
      columnAfter: afterCol,
      statsAfter: afterStats,
      sequenceAfter: afterSeq,
      sampleMappings: updatedRows.slice(0, 10),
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
  standardizePostpaidEntriesId(defaultPool, { dryRun })
    .then(async () => {
      await defaultPool.end();
    })
    .catch(async (err) => {
      console.error("Chuẩn hóa id bảng postpaid_entries thất bại:", err);
      await defaultPool.end().catch(() => {});
      process.exit(1);
    });
}

module.exports = {
  TABLE_SCHEMA,
  TABLE_NAME,
  TABLE_FULL_NAME,
  SEQUENCE_NAME,
  SEQUENCE_FULL_NAME,
  SEQUENCE_START_STR,
  STANDARD_ID_REGEX,
  standardizePostpaidEntriesId,
};
