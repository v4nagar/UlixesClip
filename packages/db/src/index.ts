import postgres from "postgres";

export { migrate, loadMigrations, migrationsDir, UTF8_DB, type Migration } from "./migrate.js";
export { backup, restore, verifyBackup, verifyRestored, readManifest, type Manifest, type VerifyReport } from "./backup.js";

/** bigint columns are returned as JS numbers only when they are safe integers; otherwise we fail loudly. */
export function connect(url = process.env.DATABASE_URL, options: postgres.Options<{}> = {}) {
  if (!url) throw new Error("DATABASE_URL is not set");
  return postgres(url, {
    max: 10,
    onnotice: () => {},
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (v: number | bigint) => String(v),
        parse: (v: string) => {
          const n = Number(v);
          if (!Number.isSafeInteger(n)) throw new RangeError(`bigint ${v} exceeds JS safe integer range`);
          return n;
        },
      },
    },
    ...options,
  });
}
