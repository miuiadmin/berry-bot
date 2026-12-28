#!/usr/bin/env bun
// 旧库导入逐列对账（2026-12-28 复盘 W5 第 8 项的剩下一半）。
//
//   对一份真实旧库副本跑一次 `berry-importer legacy --dry-run`，把报告里的
//   `legacy_states`（投递状态 / 归档与否 / 归档理由 / 有无读水位 / 有无机器 / 置顶）
//   与本脚本对同一个 SQLite 文件的独立 SQL 分组逐项比对——必须差异 0。
//   再给 `--mysql <临时库 URL>`（用同一个导入器把这份快照完整导进去过的库）时，
//   把导入后的 MySQL 状态按旧行为对照表 C 的映射规则与旧库对照：
//     · 必须相等：会话/消息总数、投递状态×有无 invoked_at、归档数（= 旧库非中枢自身
//       归档数；中枢自己归档的 Hub restart 不采信，按设计留着活跃）、机器数、
//       带 machine_id 的会话数、项目置顶、全局置顶（metadata.globalPinned）。
//     · 只作告知：读水位（新中枢按读者记 read_state，旧库单读者 read_revision 不搬）。
//
// 用法：
//   bun rust/deploy/scripts/reconcile-legacy-import.ts --legacy /tmp/berry-final.db [选项]
// 选项：
//   --legacy <sqlite>     旧库副本路径（只读打开）
//   --importer <path>     berry-importer 二进制；默认 BERRY_IMPORTER_BIN /
//                         ~/.cargo-target/debug / ~/.cargo-target-deploy/release / rust/dist
//   --mysql <url>         已导入同一份快照的临时 MySQL；给上才做导入后对照
//   --json                把两边分组与比对结果打成 JSON（写台账用）
//   -h, --help
//
// 绝不写任何库：SQLite 只读打开，MySQL 走只读查询（临时库由调用者建好；`rehearse-legacy-import.sh`
// 的 berry-mysql-rehearsal 或 `docker run --rm mysql:8.4` 都行）。
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const HUB_OWN_ARCHIVE_REASONS = new Set(["Hub restart", "Session crashed"]);

type SessionStates = {
    total: number;
    archived: number;
    archive_reason: Record<string, number>;
    archived_by_hub: number;
    archived_by_owner: number;
    with_read_watermark: number;
    with_machine: number;
    pinned: number;
    global_pinned: number;
};
type MessageGroup = { delivery_state: string | null; invoked_at_null: boolean; count: number };
type MessageStates = { total: number; groups: MessageGroup[] };
type StateCounts = { sessions: SessionStates; messages: MessageStates; machines: number };

type DryRunReport = {
    sessions_total: number;
    messages_total: number;
    machines_total: number;
    dry_run: boolean;
    legacy_states?: StateCounts;
};

function usage(): void {
    const text = readFileSync(import.meta.path, "utf8");
    const head = text
        .split("\n")
        .filter((line) => line.startsWith("//"))
        .map((line) => line.replace(/^\/\/ ?/, ""));
    console.log(head.slice(0, 24).join("\n"));
}

function parseArgs(argv: string[]) {
    const out: { legacy?: string; importer?: string; mysql?: string; json: boolean; help: boolean } = { json: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--legacy") out.legacy = argv[++i];
        else if (arg === "--importer") out.importer = argv[++i];
        else if (arg === "--mysql") out.mysql = argv[++i];
        else if (arg === "--json") out.json = true;
        else if (arg === "-h" || arg === "--help") out.help = true;
        else {
            console.error(`reconcile-legacy-import: 未知参数 ${arg}`);
            process.exit(2);
        }
    }
    return out;
}

/** Group the legacy SQLite file directly — independent of the importer's own reader. */
function groupLegacy(path: string): StateCounts {
    const db = new Database(path, { readonly: true });
    const tableExists = (name: string): boolean =>
        Number((db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name) as { n: number }).n) > 0;
    const columns = (table: string): Set<string> =>
        new Set((db.query(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name));

    const sessionCols = columns("sessions");
    const messageCols = columns("messages");
    const sessions = db.query("SELECT * FROM sessions").all() as Record<string, unknown>[];

    const states: SessionStates = {
        total: sessions.length,
        archived: 0,
        archive_reason: {},
        archived_by_hub: 0,
        archived_by_owner: 0,
        with_read_watermark: 0,
        with_machine: 0,
        pinned: 0,
        global_pinned: 0,
    };
    for (const row of sessions) {
        let meta: Record<string, unknown> | null = null;
        if (typeof row.metadata === "string" && row.metadata.length > 0) {
            try {
                const parsed = JSON.parse(row.metadata);
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed;
            } catch {
                meta = null;
            }
        }
        if (meta && meta.lifecycleState === "archived") {
            states.archived += 1;
            const rawReason = typeof meta.archiveReason === "string" ? meta.archiveReason.trim() : "";
            const reason = rawReason.length > 0 ? rawReason : "(none)";
            states.archive_reason[reason] = (states.archive_reason[reason] ?? 0) + 1;
            if (HUB_OWN_ARCHIVE_REASONS.has(reason)) states.archived_by_hub += 1;
            else states.archived_by_owner += 1;
        }
        const colMachine = typeof row.machine_id === "string" ? row.machine_id.trim() : "";
        const metaMachine = meta && typeof meta.machineId === "string" ? meta.machineId.trim() : "";
        if (colMachine.length > 0 || metaMachine.length > 0) states.with_machine += 1;
    }
    const count = (sql: string): number => Number((db.query(sql).get() as { n: number }).n);
    if (sessionCols.has("read_revision")) {
        states.with_read_watermark = count("SELECT COUNT(*) AS n FROM sessions WHERE COALESCE(read_revision, 0) > 0");
    }
    if (sessionCols.has("pinned")) states.pinned = count("SELECT COUNT(*) AS n FROM sessions WHERE pinned = 1");
    if (sessionCols.has("global_pinned")) {
        states.global_pinned = count("SELECT COUNT(*) AS n FROM sessions WHERE global_pinned = 1");
    }

    const messages: MessageStates = { total: tableExists("messages") ? count("SELECT COUNT(*) AS n FROM messages") : 0, groups: [] };
    if (tableExists("messages")) {
        const delivery = messageCols.has("delivery_state") ? "delivery_state" : "NULL";
        const invoked = messageCols.has("invoked_at") ? "CASE WHEN invoked_at IS NULL THEN 1 ELSE 0 END" : "0";
        const rows = db
            .query(`SELECT ${delivery} AS delivery_state, ${invoked} AS invoked_null, COUNT(*) AS n FROM messages GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2`)
            .all() as { delivery_state: string | null; invoked_null: number; n: number }[];
        for (const row of rows) {
            messages.groups.push({ delivery_state: row.delivery_state ?? null, invoked_at_null: row.invoked_null !== 0, count: Number(row.n) });
        }
    }

    const machines = tableExists("machines") ? count("SELECT COUNT(*) AS n FROM machines") : 0;
    db.close();
    return { sessions: states, messages, machines };
}

function findImporter(explicit?: string): string {
    const candidates: string[] = [];
    if (explicit) candidates.push(explicit);
    if (process.env.BERRY_IMPORTER_BIN) candidates.push(process.env.BERRY_IMPORTER_BIN);
    const home = homedir();
    candidates.push(
        join(home, ".cargo-target/debug/berry-importer"),
        join(home, ".cargo-target-deploy/release/berry-importer"),
        join(import.meta.dir, "../../dist/host-aarch64-apple-darwin/berry-importer"),
        join(import.meta.dir, "../../dist/linux-x64/berry-importer"),
    );
    for (const candidate of candidates) {
        if (candidate && existsSync(candidate)) return resolve(candidate);
    }
    console.error("reconcile-legacy-import: 找不到 berry-importer 二进制；用 --importer 指定，或设置 BERRY_IMPORTER_BIN");
    process.exit(2);
}

function sortGroups(groups: MessageGroup[]): MessageGroup[] {
    return [...groups].sort((a, b) => {
        const ka = `${a.delivery_state ?? ""}|${a.invoked_at_null ? 1 : 0}`;
        const kb = `${b.delivery_state ?? ""}|${b.invoked_at_null ? 1 : 0}`;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
}

function sortReason(map: Record<string, number>): Record<string, number> {
    const out: Record<string, number> = {};
    for (const key of Object.keys(map).sort()) out[key] = map[key];
    return out;
}

function normalize(counts: StateCounts): StateCounts {
    return {
        sessions: { ...counts.sessions, archive_reason: sortReason(counts.sessions.archive_reason ?? {}) },
        messages: { total: counts.messages.total, groups: sortGroups(counts.messages.groups ?? []) },
        machines: counts.machines,
    };
}

function canonical(value: unknown): string {
    return JSON.stringify(normalize(value as StateCounts));
}

type Comparison = { name: string; old: string; reported: string; equal: boolean };

/** Flatten a StateCounts into comparable rows. */
function rows(counts: StateCounts): [string, string][] {
    const s = counts.sessions;
    const out: [string, string][] = [
        ["sessions.total", String(s.total)],
        ["sessions.archived", String(s.archived)],
        ["sessions.archived_by_hub", String(s.archived_by_hub)],
        ["sessions.archived_by_owner", String(s.archived_by_owner)],
    ];
    for (const [reason, n] of Object.entries(sortReason(s.archive_reason ?? {}))) {
        out.push([`sessions.archive_reason[${reason}]`, String(n)]);
    }
    out.push(
        ["sessions.with_read_watermark", String(s.with_read_watermark)],
        ["sessions.with_machine", String(s.with_machine)],
        ["sessions.pinned", String(s.pinned)],
        ["sessions.global_pinned", String(s.global_pinned)],
        ["messages.total", String(counts.messages.total)],
    );
    for (const g of sortGroups(counts.messages.groups ?? [])) {
        out.push([`messages.delivery[${g.delivery_state ?? "(null)"},invoked_at_null=${g.invoked_at_null}]`, String(g.count)]);
    }
    out.push(["machines", String(counts.machines)]);
    return out;
}

function compareRows(label: string, oldRows: [string, string][], newRows: [string, string][]): Comparison[] {
    const oldMap = new Map(oldRows);
    const newMap = new Map(newRows);
    const names = [...new Set([...oldMap.keys(), ...newMap.keys()])];
    return names.map((name) => ({
        name: `${label}.${name}`,
        old: oldMap.get(name) ?? "-",
        reported: newMap.get(name) ?? "-",
        equal: (oldMap.get(name) ?? "-") === (newMap.get(name) ?? "-"),
    }));
}

function printTable(title: string, comparisons: Comparison[]): void {
    console.log(`\n== ${title}`);
    const width = Math.max(...comparisons.map((c) => c.name.length), 8);
    console.log(`${"项".padEnd(width, " ")}  ${"旧库".padStart(8)}  ${"导入器".padStart(8)}  结果`);
    for (const c of comparisons) {
        console.log(`${c.name.padEnd(width, " ")}  ${c.old.padStart(8)}  ${c.reported.padStart(8)}  ${c.equal ? "ok" : "DIFF"}`);
    }
}

async function compareImported(mysqlUrl: string, legacy: StateCounts, report: DryRunReport): Promise<Comparison[]> {
    const sql = new SQL(mysqlUrl);
    try {
        const count = async (query: string): Promise<number> => {
            const rows = (await sql.unsafe(query)) as { n: number | bigint | string }[];
            return Number(rows[0]?.n ?? 0);
        };
        const newTotal = await count("SELECT COUNT(*) AS n FROM sessions");
        const newArchived = await count("SELECT COUNT(*) AS n FROM sessions WHERE status = 'archived'");
        const newMessages = await count("SELECT COUNT(*) AS n FROM messages");
        const newMachines = await count("SELECT COUNT(*) AS n FROM machines");
        const newWithMachine = await count("SELECT COUNT(*) AS n FROM sessions WHERE machine_id IS NOT NULL AND machine_id <> ''");
        const newPinned = await count("SELECT COUNT(*) AS n FROM sessions WHERE pinned = 1");
        const newGlobalPinned = await count(
            "SELECT COUNT(*) AS n FROM sessions WHERE metadata IS NOT NULL AND JSON_VALID(metadata) AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.globalPinned')) = 'true'",
        );
        const newGroups = ((await sql.unsafe(
            "SELECT delivery_state, (invoked_at IS NULL) AS invoked_null, COUNT(*) AS n FROM messages GROUP BY 1, 2",
        )) as { delivery_state: string | null; invoked_null: number; n: number }[]).map((row) => ({
            delivery_state: row.delivery_state ?? null,
            invoked_at_null: Number(row.invoked_null) !== 0,
            count: Number(row.n),
        }));
        const newReadState = await count("SELECT COUNT(*) AS n FROM session_read_state");

        const old = legacy.sessions;
        const oldMessageRows: [string, string][] = [
            ["total", String(legacy.messages.total)],
            ...sortGroups(legacy.messages.groups).map(
                (g): [string, string] => [`delivery[${g.delivery_state ?? "(null)"},invoked_at_null=${g.invoked_at_null}]`, String(g.count)],
            ),
        ];
        const newMessageRows: [string, string][] = [
            ["total", String(newMessages)],
            ...sortGroups(newGroups).map(
                (g): [string, string] => [`delivery[${g.delivery_state ?? "(null)"},invoked_at_null=${g.invoked_at_null}]`, String(g.count)],
            ),
        ];
        const sessionRows: [string, string][] = [
            ["total", String(newTotal)],
            ["archived (owner-archived on the old hub)", String(newArchived)],
            ["active", String(newTotal - newArchived)],
            ["with_machine", String(newWithMachine)],
            ["pinned", String(newPinned)],
            ["global_pinned", String(newGlobalPinned)],
        ];
        const oldSessionRows: [string, string][] = [
            ["total", String(old.total)],
            ["archived (owner-archived on the old hub)", String(old.archived_by_owner)],
            ["active", String(old.total - old.archived_by_owner)],
            ["with_machine", String(old.with_machine)],
            ["pinned", String(old.pinned)],
            ["global_pinned", String(old.global_pinned)],
        ];
        const comparisons: Comparison[] = [
            ...compareRows("sessions", oldSessionRows, sessionRows),
            ...compareRows("messages", oldMessageRows, newMessageRows),
            ...compareRows("machines", [["count", String(legacy.machines)]], [["count", String(newMachines)]]),
        ];
        // Informational only: the old hub's single-reader watermark is not carried
        // (the new hub keeps read state per reader; the cutover marked all read).
        comparisons.push({
            name: "read_watermark.info",
            old: `${old.with_read_watermark} legacy session(s) had read_revision > 0`,
            reported: `${newReadState} session_read_state row(s) after import`,
            equal: true,
        });
        return comparisons;
    } finally {
        await sql.close();
    }
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        usage();
        process.exit(0);
    }
    if (!args.legacy) {
        usage();
        console.error("\nreconcile-legacy-import: 缺少 --legacy <sqlite>");
        process.exit(2);
    }
    const legacyPath = resolve(args.legacy);
    if (!existsSync(legacyPath)) {
        console.error(`reconcile-legacy-import: 没有旧库文件 ${legacyPath}`);
        process.exit(2);
    }
    const importer = findImporter(args.importer);

    const oldCounts = normalize(groupLegacy(legacyPath));

    // The importer's dry-run reads the same file and reports the grouping it saw.
    const proc = Bun.spawnSync([importer, "legacy", "--sqlite", legacyPath, "--mysql", "mysql://dry-run@127.0.0.1:1/none", "--dry-run"], {
        stdout: "pipe",
        stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
        console.error("reconcile-legacy-import: importer dry-run 失败");
        console.error(proc.stderr.toString().slice(0, 2000));
        process.exit(1);
    }
    let report: DryRunReport;
    try {
        report = JSON.parse(proc.stdout.toString()) as DryRunReport;
    } catch (err) {
        console.error("reconcile-legacy-import: dry-run 的 stdout 不是 JSON", err);
        process.exit(1);
    }
    const reported = report.legacy_states ?? null;
    const dryComparisons: Comparison[] = reported
        ? compareRows("legacy", rows(oldCounts), rows(normalize(reported)))
        : [{ name: "legacy_states", old: "present", reported: "absent (old importer?)", equal: false }];

    let importedComparisons: Comparison[] | null = null;
    if (args.mysql) {
        importedComparisons = await compareImported(args.mysql, oldCounts, report);
    }

    const failures = [
        ...dryComparisons.filter((c) => !c.equal).map((c) => `dry-run vs SQLite: ${c.name} old=${c.old} reported=${c.reported}`),
        ...(importedComparisons ?? []).filter((c) => !c.equal && !c.name.endsWith(".info")).map((c) => `imported MySQL: ${c.name} expected=${c.old} got=${c.reported}`),
    ];

    if (args.json) {
        console.log(
            JSON.stringify(
                {
                    legacy: legacyPath,
                    importer,
                    sqlite: oldCounts,
                    dry_run_states: reported,
                    dry_run: { comparisons: dryComparisons, pass: dryComparisons.every((c) => c.equal) },
                    mysql: args.mysql ? { url: args.mysql, comparisons: importedComparisons, pass: (importedComparisons ?? []).every((c) => c.equal || c.name.endsWith(".info")) } : null,
                    pass: failures.length === 0,
                },
                null,
                2,
            ),
        );
        process.exit(failures.length === 0 ? 0 : 1);
    }

    printTable("旧库 SQL 分组（独立） vs 导入器 dry-run 的 legacy_states —— 必须一致", dryComparisons);
    if (importedComparisons) {
        printTable("导入后 MySQL（临时库）按对照表 C 的映射规则对照（info 行只作告知，不参与判定）", importedComparisons);
    }
    console.log("");
    if (failures.length === 0) {
        console.log(
            `PASS: dry-run 的每类状态计数与旧库独立 SQL 分组逐项相等（差异 0）` +
                (importedComparisons ? "；导入后 MySQL 对照亦无差异（读水位一行仅告知）" : ""),
        );
        process.exit(0);
    }
    console.error(`FAIL: ${failures.length} 项差异`);
    for (const line of failures) console.error(`  - ${line}`);
    process.exit(1);
}

await main();