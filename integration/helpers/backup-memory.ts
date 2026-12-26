import { db } from "../../src/lib/db";
import { runDailyBackups } from "../../src/lib/backups/service";
import { restoreSnapshot } from "../../src/lib/backups/restore";

async function measure() {
  const url = new URL(process.env.DATABASE_URL!);
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
    throw Error("Isolated local database required");
  }
  await db.$queryRaw`SELECT 1`;
  const idle = process.memoryUsage();
  let rss = idle.rss;
  let heap = idle.heapUsed;
  function sample() {
    const current = process.memoryUsage();
    rss = Math.max(rss, current.rss);
    heap = Math.max(heap, current.heapUsed);
  }
  const timer = setInterval(sample, 10);
  try {
    const [, , restaurantId, backupId] = process.argv;
    const result = backupId ? await restoreSnapshot({ restaurantId, backupId }) : await runDailyBackups();
    sample();
    console.log(JSON.stringify({ result, rss: rss - idle.rss, heap: heap - idle.heapUsed }));
  } finally {
    clearInterval(timer);
    await db.$disconnect();
  }
}

measure().catch(error => { console.error(error); process.exitCode = 1; });
