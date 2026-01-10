import fs from "node:fs";
import path from "node:path";

import duckdb from "duckdb";
import { Pool } from "pg";

type CompanyRow = {
  corp_number: string | null;
  company_name: string | null;
  company_name_kana: string | null;
  postal_code: string | null;
  normalized_postal_code: string | null;
  prefecture: string | null;
  city: string | null;
  address_line: string | null;
  normalized_address: string | null;
  normalized_name: string | null;
  website: string | null;
  business_summary: string | null;
  business_type: string | null;
  updated_at: string | null;
};

const REQUIRED_ENV = ["DATABASE_URL", "GBIZ_CSV_PATH"] as const;

const batchSize = Number.parseInt(process.env.INGEST_BATCH_SIZE ?? "1000", 10);
const limitTotal = Number.parseInt(process.env.INGEST_LIMIT ?? "0", 10);

const hasMissingEnv = REQUIRED_ENV.some((key) => !process.env[key]);
if (hasMissingEnv) {
  console.error(
    "Missing env: DATABASE_URL and GBIZ_CSV_PATH are required. Example:\n" +
      "DATABASE_URL=postgres://user:pass@localhost:5432/db GBIZ_CSV_PATH=data/raw/Kihonjoho_UTF-8.csv npm run ingest",
  );
  process.exit(1);
}

const csvPath = process.env.GBIZ_CSV_PATH as string;
const csvFullPath = path.resolve(csvPath);

if (!fs.existsSync(csvFullPath)) {
  console.error(`CSV file not found: ${csvFullPath}`);
  process.exit(1);
}

const sanitizePath = (value: string) => value.replace(/'/g, "''");

const baseSelect = `
  SELECT
    "法人番号" AS corp_number,
    "商号または名称" AS company_name,
    "商号または名称（カナ）" AS company_name_kana,
    "郵便番号" AS postal_code,
    replace(COALESCE("郵便番号", ''), '-', '') AS normalized_postal_code,
    "都道府県" AS prefecture,
    "市区町村（郡）" AS city,
    "番地以下" AS address_line,
    COALESCE("都道府県", '') || COALESCE("市区町村（郡）", '') || COALESCE("番地以下", '') AS normalized_address,
    replace(replace(COALESCE("商号または名称", ''), '　', ''), ' ', '') AS normalized_name,
    "WebサイトURL" AS website,
    "事業概要" AS business_summary,
    "事業種目" AS business_type,
    "最終更新日" AS updated_at
  FROM read_csv_auto('${sanitizePath(csvFullPath)}', header=true, all_varchar=true)
`;

const main = async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();

  await client.query(`
    CREATE TABLE IF NOT EXISTS companies (
      corp_number TEXT PRIMARY KEY,
      company_name TEXT NOT NULL,
      company_name_kana TEXT,
      postal_code TEXT,
      normalized_postal_code TEXT,
      prefecture TEXT,
      city TEXT,
      address_line TEXT,
      normalized_address TEXT,
      normalized_name TEXT,
      website TEXT,
      business_summary TEXT,
      business_type TEXT,
      updated_at TEXT
    );
  `);

  const db = new duckdb.Database(":memory:");
  const conn = db.connect();

  const queryAll = (sql: string) =>
    new Promise<CompanyRow[]>((resolve, reject) => {
      conn.all(sql, (err, rows) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(rows as CompanyRow[]);
      });
    });

  const insertBatch = async (rows: CompanyRow[]) => {
    if (rows.length === 0) {
      return;
    }

    const values: Array<string | null> = [];
    const placeholders = rows
      .map((row, index) => {
        const offset = index * 14;
        values.push(
          row.corp_number,
          row.company_name,
          row.company_name_kana,
          row.postal_code,
          row.normalized_postal_code,
          row.prefecture,
          row.city,
          row.address_line,
          row.normalized_address,
          row.normalized_name,
          row.website,
          row.business_summary,
          row.business_type,
          row.updated_at,
        );
        return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11}, $${offset + 12}, $${offset + 13}, $${offset + 14})`;
      })
      .join(", ");

    await client.query(
      `
        INSERT INTO companies (
          corp_number,
          company_name,
          company_name_kana,
          postal_code,
          normalized_postal_code,
          prefecture,
          city,
          address_line,
          normalized_address,
          normalized_name,
          website,
          business_summary,
          business_type,
          updated_at
        )
        VALUES ${placeholders}
        ON CONFLICT (corp_number) DO UPDATE SET
          company_name = EXCLUDED.company_name,
          company_name_kana = EXCLUDED.company_name_kana,
          postal_code = EXCLUDED.postal_code,
          normalized_postal_code = EXCLUDED.normalized_postal_code,
          prefecture = EXCLUDED.prefecture,
          city = EXCLUDED.city,
          address_line = EXCLUDED.address_line,
          normalized_address = EXCLUDED.normalized_address,
          normalized_name = EXCLUDED.normalized_name,
          website = EXCLUDED.website,
          business_summary = EXCLUDED.business_summary,
          business_type = EXCLUDED.business_type,
          updated_at = EXCLUDED.updated_at;
      `,
      values,
    );
  };

  let offset = 0;
  let processed = 0;

  console.log(`Starting ingest from ${csvFullPath}`);

  while (true) {
    const remaining = limitTotal > 0 ? Math.max(limitTotal - processed, 0) : 0;
    const limit = limitTotal > 0 ? Math.min(batchSize, remaining) : batchSize;

    if (limitTotal > 0 && remaining === 0) {
      break;
    }

    const rows = await queryAll(`${baseSelect} LIMIT ${limit} OFFSET ${offset}`);
    if (rows.length === 0) {
      break;
    }

    await insertBatch(rows);

    processed += rows.length;
    offset += rows.length;

    if (processed % 10000 === 0) {
      console.log(`Processed ${processed} rows`);
    }
  }

  console.log(`Ingest completed. Processed ${processed} rows.`);

  conn.close();
  db.close();
  client.release();
  await pool.end();
};

main().catch((error) => {
  console.error("Ingest failed:", error);
  process.exit(1);
});
