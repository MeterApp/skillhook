import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "./config.js";
import { JobTrace, measureDirectory, processRows } from "./resource-trace.js";
import { WorktreeTracker, parseCwds } from "./worktree-trace.js";
import { tempHome } from "./test-support/helpers.js";

describe("worktree attribution", () => {
  it("keeps directory lookup opt-in and bounds roots", () => {
    expect(ConfigSchema.parse({}).resource_worktrees).toBeUndefined();
    expect(ConfigSchema.safeParse({ resource_worktrees: { work: "./not-absolute" } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ resource_worktrees: { work: "~/.codex/worktrees" } }).success).toBe(true);
    expect(ConfigSchema.safeParse({ resource_worktrees: Object.fromEntries(Array.from({length:9},(_,i)=>["w"+i,"/test"])) }).success).toBe(false);
  });

  it("parses only requested cwd records, even around newlines and lookalike process IDs", () => {
    expect(parseCwds("p50\0\nfcwd\0n/tmp/project\np99\0\np500\0\nfcwd\0n/tmp/other\0\np99\0\nfcwd\0n/tmp/hello\0", new Set([50,99])))
      .toEqual(new Map([[50,"/tmp/project\np99"],[99,"/tmp/hello"]]));
  });

  it("attributes sibling worktrees separately and never follows a link or a replacement directory", async () => {
    const { home } = tempHome("worktree-boundary-");
    try {
      const root = path.join(home,"trees");
      for (const name of ["one","two","origin"]) mkdirSync(path.join(root,name),{recursive:true});
      symlinkSync(home,path.join(root,"unrelated"),"dir");
      const paths = new Map([[1,root+"/one/deep/path"],[2,root+"/one"],[3,root+"/two"],[4,root+"-other/one"],
        [5,root+"/origin/nested"],[6,root+"/unrelated"],[7,root+"/../one"]]);
      const tracker = await WorktreeTracker.open({ codex:root },root+"/origin",measureDirectory,async()=>paths);
      const usage = [...paths.keys()].map((pid)=>({pid,rss:1024,delta:100}));
      await tracker!.sample(usage,1000,false);
      expect(tracker!.spans.map((s)=>s.label)).toEqual(["codex/one","codex/two"]);
      writeFileSync(root+"/one/fixture",Buffer.alloc(65536,1));
      renameSync(root+"/two",root+"/old");
      mkdirSync(root+"/two");
      await tracker!.finish(false);
      await tracker!.sample(usage.slice(0,1),60_000,true);
      expect(tracker!.spans[0]).toMatchObject({peak_rss_bytes:2048,peak_processes:2,cpu_ms:200,after_exit:{processes:1,pids:[1]}});
      expect(tracker!.spans[0]!.directory!.after_bytes).toBeGreaterThan(tracker!.spans[0]!.directory!.before_bytes!);
      expect(tracker!.spans[1]!.directory!.after_bytes).toBeUndefined();
      expect(JSON.stringify(tracker!.spans)).not.toContain(home);
      expect(JSON.stringify(tracker!.spans)).not.toContain("deep");
    } finally {
      rmSync(home,{recursive:true,force:true});
    }
  });

  it("measures a real child under a declared worktree without exposing the root",async()=>{
    const {home}=tempHome("worktree-child-");
    const cwd=path.join(home,"trees","sibling");
    mkdirSync(cwd,{recursive:true});
    const child=spawn(process.execPath,["-e","setInterval(()=>{},10000)"],{cwd,env:{},stdio:"ignore",detached:true});
    try {
      await once(child,"spawn");
      const trace = new JobTrace();
      await trace.beginDirectory(path.join(home,"jobs"),{ sample:path.join(home,"trees") });
      const pid=child.pid!;
      trace.start(pid);
      const proc=processRows(`${pid} 1 ${pid} 100 00:00:01 Mon Dec 21 12:00:00 2026 S`);
      await trace.observe(proc,Date.now());
      writeFileSync(path.join(cwd,"out"),Buffer.alloc(65536,1));
      await trace.endDirectory();
      expect(trace.data.worktrees).toMatchObject([{label:"sample/sibling",peak_processes:1,cpu_ms:1000}]);
      const size=trace.data.worktrees![0]!.directory!;
      expect(size.after_bytes).toBeGreaterThan(size.before_bytes!);
      expect(JSON.stringify(trace.data)).not.toContain(home);
    } finally {
      if(child.exitCode===null && !child.signalCode) {
        const closed=once(child,"close");
        child.kill("SIGKILL");
        await closed;
      }
      rmSync(home,{recursive:true,force:true});
    }
  });
});
