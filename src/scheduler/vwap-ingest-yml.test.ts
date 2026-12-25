import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { VWAP_DISPATCH_CRON, VWAP_READCHECK_CRON } from "../shared/vwap-schedule.js";
import { routeCron } from "./stock.js";
import { isTimedCron } from "./timed.js";

describe("通常VWAPのCF移管と既存Yahoo直列契約", () => {
  const yml = readFileSync(new URL("../../.github/workflows/vwap-ingest.yml", import.meta.url), "utf8");
  const config = readFileSync(new URL("../../wrangler.toml", import.meta.url), "utf8");
  it("wranglerの全cronは一意で、timed/定時のどちらか一方にだけ届く", () => {
    const list = config.match(/crons = \[([^\]]+)\]/)?.[1];
    expect(list).toBeDefined();
    const crons = [...list!.matchAll(/"([^"]+)"/g)].map(m => m[1]);
    expect(crons.length).toBe(new Set(crons).size);
    for (const cron of crons) {
      const timed = isTimedCron(cron);
      let routed = true;
      try { routeCron(cron); } catch { routed = false; }
      // 両方true (先勝ちで片方が死ぬ) と両方false (未知cronで落ちる) を禁止。
      expect(timed !== routed, cron).toBe(true);
    }
    expect(isTimedCron(VWAP_DISPATCH_CRON)).toBe(false);
    expect(routeCron(VWAP_DISPATCH_CRON)).toBe("vwap-dispatch");
    expect(routeCron(VWAP_READCHECK_CRON)).toBe("vwap-readcheck");
  });
  it("日足/5分足のGH cronだけを廃止して同平日17時CFと期限照会へ移す", () => {
    expect(yml).not.toContain("0 8 * * 1,3,5");
    expect(yml).not.toContain("  schedule:"); // 信用残も同時刻のCFへ移管
    expect(yml).toContain("- scheduled-margin");
    expect(yml.match(/'vwap-margin/g)).toHaveLength(2); // workflowとsource両方をYahooから分離
    expect(config).toContain(`"${VWAP_DISPATCH_CRON}"`);
    expect(config).toContain(`"${VWAP_READCHECK_CRON}"`);
    expect(yml).toContain("- scheduled-daily-intra");
    expect(yml).toContain('daily_args+=("--scheduled-date=$SCHEDULED_DATE")');
    expect(yml).toContain('intra_args+=("--scheduled-date=$SCHEDULED_DATE")');
    expect(yml).toContain('pnpm ingest:vwap-intra "${intra_args[@]}"');
  });
  it("通常direct/明示保存原本・source lock/上限/ABORT出口を維持する", () => {
    expect(yml).toContain('"$DAILY_SESSION_SOURCE" != "yahoo-direct"');
    expect(yml).toContain('"$DAILY_SESSION_SOURCE" = "archived-jp-leg"');
    expect(yml).toContain("group: yahoo-source");
    expect(yml).toContain("queue: max");
    expect(yml).toContain('CONC: "1"');
    expect(yml).toContain("timeout-minutes: 360");
    expect(yml).toContain("uses: ./.github/actions/record-job-clock");
    expect(yml).toContain("daily_args=(--yahoo-direct)");
    expect(yml).toContain("intra_args=(--yahoo-direct)");
    expect(yml).toContain("budget_args=(--yahoo-direct)");
    expect(yml).toContain('pnpm ingest:vwap-intra --yahoo-direct "--scheduled-date=$SCHEDULED_DATE"');
    for (const job of [yml.split("  ingest:\n")[1].split("  ingest-intra:\n")[0], yml.split("  ingest-intra:\n")[1].split("  scheduled-result:\n")[0]]) {
      expect(job.indexOf("uses: ./.github/actions/record-job-clock")).toBeGreaterThan(0);
      expect(job.indexOf("uses: ./.github/actions/record-job-clock")).toBeLessThan(job.indexOf("--yahoo-direct"));
    }
    expect(yml).toContain('[ "$daily_rc" -ne 0 ] && [ "$daily_rc" -ne 1 ]');
  });
  it("定時だけdaily閉鎖artifactを同run/attemptの別Yahoo jobへ渡し、全0だけ最終成功", () => {
    expect(yml).toContain("needs.ingest.outputs.daily_closed == 'true'");
    expect(yml).toContain("steps.admission.outcome == 'success' && steps.prices.outputs.daily_closed");
    expect(yml.match(/name: vwap-admission-\$\{\{ github.run_id \}\}-\$\{\{ github.run_attempt \}\}/g)).toHaveLength(2);
    expect(yml).toContain("needs: [ingest, ingest-intra]");
    expect(yml).toContain("0:1|1:0|1:1) exit 1");
    expect(yml).not.toContain("continue-on-error:");
  });
  it("5分足の後に、Yahooの停止で終わった夜を除いて保留中の日足だけを取り直す", () => {
    const job = yml.split("  ingest-intra:\n")[1].split("  scheduled-result:\n")[0];
    const retry = job.split("      - name: 保留中の日足を取り直す\n")[1].split("      - name:")[0];
    expect(job.indexOf("pnpm ingest:vwap-intra")).toBeLessThan(job.indexOf("pnpm ingest:vwap-daily --yahoo-direct --held"));
    expect(retry).toContain("!cancelled() && (steps.intra.outputs.intra_exit == '0' || steps.intra.outputs.intra_exit == '1')");
    expect(yml.match(/--held/g)).toHaveLength(1);
  });
  /** 1ステップの run を取り出し、偽のコマンドを先に置いて実行する。 */
  function runStep(name: string, env: Record<string, string>, files: Record<string, string>) {
    const script = yml.split(`      - name: ${name}\n`)[1].split("        run: |\n")[1].split(/\n {0,8}\S/)[0]
      .split("\n").map(line => line.slice(10)).join("\n");
    const dir = mkdtempSync(join(tmpdir(), "vwap-resume-")), output = join(dir, "output"), calls = join(dir, "calls");
    try {
      writeFileSync(output, ""); writeFileSync(calls, "");
      writeFileSync(join(dir, "gh"), '#!/bin/bash\necho "$*" >> "$CALLS"\n'); chmodSync(join(dir, "gh"), 0o700);
      mkdirSync(join(dir, ".vwap-summaries"));
      for (const [file, body] of Object.entries(files)) writeFileSync(join(dir, ".vwap-summaries", file), body);
      const child = spawnSync("bash", ["-e", "-c", script], { cwd: dir, encoding: "utf8", timeout: 15_000,
        env: { ...process.env, ...env, PATH: `${dir}:${process.env.PATH}`, CALLS: calls, GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "owner/repo", GITHUB_REF_NAME: "main" } });
      return { status: child.status, stderr: child.stderr, output: readFileSync(output, "utf8"),
        calls: readFileSync(calls, "utf8").split("\n").slice(0, -1) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  it("途中で止まった定時の夜だけ、続きを手動用の対象で1回出す", () => {
    const job = yml.split("  resume:\n")[1].split("  scheduled-result:\n")[0];
    expect(job).toContain("needs: [ingest, ingest-intra]");
    expect(job).toContain("if: ${{ !cancelled() && inputs.target == 'scheduled-daily-intra' && (needs.ingest.outputs.daily_closed != 'true' || needs.ingest-intra.outputs.intra_exit == '2') }}");
    // 続きの対象は定時用ではないので、上の条件に当たらず、もう一度は出ない。
    expect([...job.matchAll(/target=([a-z-]+)/g)].map(m => m[1])).toEqual(["intra", "daily", "intra"]);
    // 起動の権限は、このjobにだけ付ける。
    expect(yml.match(/actions: write/g)).toHaveLength(1);
    expect(job).toContain("actions: write");
    const common = "workflow run vwap-ingest.yml --repo owner/repo --ref main";
    // 日足が止まった夜は、日足と5分足を別の実行にする (間に18時の株価取得が入れるように)。
    const daily = runStep("続きを出す", { DAILY_CLOSED: "false", REST_CODES: "" }, {});
    expect(daily.status, daily.stderr).toBe(0);
    expect(daily.calls).toEqual([`${common} -f target=daily`, `${common} -f target=intra -f intra_range=5d`]);
    const intra = runStep("続きを出す", { DAILY_CLOSED: "true", REST_CODES: "1301,130A" }, {});
    expect(intra.status, intra.stderr).toBe(0);
    expect(intra.calls).toEqual([`${common} -f target=intra -f intra_range=5d -f intra_codes=1301,130A`]);
  });
  it("5分足が途中で止まったら、保存の済んでいない銘柄だけを続きへ渡す", () => {
    const job = yml.split("  ingest-intra:\n")[1].split("  resume:\n")[0];
    expect(job).toContain("rest_codes: ${{ steps.rest.outputs.codes }}");
    expect(job).toContain("if: ${{ !cancelled() && steps.intra.outputs.intra_exit == '2' }}");
    const outcomes = Object.fromEntries(["written", "skipped", "empty", "error", "unknown", "notStarted"]
      .map((status, i) => [`100${i}`, { status }]));
    const rest = runStep("残った銘柄を控える", {}, {
      "vwap-ingest-intra-20261225-1.1.json": JSON.stringify({ outcomes }),
      "vwap-scheduled-admission-1.1.json": "{}",
    });
    expect(rest.status, rest.stderr).toBe(0);
    expect(rest.output).toBe("codes=1003,1004,1005\n");
  });
  it.each([0, 1, 2, 137])("実workflow日足exit%dは既知0/1だけを閉鎖し、同jobで5分足を開始しない", rc => {
    const section=yml.split("      - name: VWAP daily + intra → R2\n")[1].split("      - name: 定時日足の同run受付記録を保存")[0];
    const script=section.split("        run: |\n")[1].split("\n").map(line=>line.startsWith("          ")?line.slice(10):line).join("\n");
    const dir=mkdtempSync(join(tmpdir(),"vwap-daily-workflow-")),output=join(dir,"output"),calls=join(dir,"calls");
    writeFileSync(output,"");writeFileSync(calls,"");
    writeFileSync(join(dir,"pnpm"),'#!/bin/bash\nprintf "%s\\n" "$1" >> "$CALLS"\nif [ "$1" = "ingest:vwap-daily" ]; then exit "$TEST_DAILY_RC"; fi\nexit 99\n');chmodSync(join(dir,"pnpm"),0o700);
    try {
      const child=spawnSync("bash",["-e","-c",script],{encoding:"utf8",timeout:15_000,env:{...process.env,PATH:`${dir}:${process.env.PATH}`,CALLS:calls,TEST_DAILY_RC:String(rc),
        GITHUB_OUTPUT:output,TARGET:"scheduled-daily-intra",SCHEDULED_DATE:"2026-10-14",DAILY_SESSION_SOURCE:"yahoo-direct",DAILY_SESSION_DATE:"",DAILY_ONLY:"false",DAILY_CODES:""}});
      expect(child.error).toBeUndefined();expect(child.status,child.stderr).toBe(rc===0?0:rc===1?1:2);
      expect(readFileSync(calls,"utf8")).toBe("ingest:vwap-daily\n");
      expect(readFileSync(output,"utf8")).toBe(rc===0||rc===1?`daily_exit=${rc}\ndaily_closed=true\n`:"");
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
});
