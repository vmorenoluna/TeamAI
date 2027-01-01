/**
 * The one way for a test to put a fake `claude` on PATH (lint enforces it).
 *
 * Windows `spawn('claude')` only finds .exe/.com files, so a claude.cmd shim is
 * skipped in favour of any installed CLI. A compiled claude.exe runs stub.cmd
 * beside it instead.
 */
import { execFileSync } from 'child_process';
import { chmodSync, writeFileSync } from 'fs';
import { join } from 'path';

export interface ClaudeStubScripts {
  /**
   * Body of the batch file claude.exe runs on Windows. It gets the first two
   * arguments, reduced to safe characters, as %STUB_ARG1% and %STUB_ARG2%.
   */
  win32: string;
  /** Body of the `claude` shell script elsewhere, without the shebang. */
  posix: string;
}

const LAUNCHER = `using System;
using System.Diagnostics;
using System.Text.RegularExpressions;
class Stub {
  static int Main(string[] args) {
    var script = AppDomain.CurrentDomain.BaseDirectory + "stub.cmd";
    var info = new ProcessStartInfo(Environment.GetEnvironmentVariable("ComSpec"), "/d /s /c \\"\\"" + script + "\\"\\"");
    info.UseShellExecute = false;
    for (var i = 0; i < 2; i++) {
      var arg = i < args.Length ? Regex.Replace(args[i], "[^A-Za-z0-9._-]", "_") : "";
      info.EnvironmentVariables["STUB_ARG" + (i + 1)] = arg;
    }
    var child = Process.Start(info);
    child.WaitForExit();
    return child.ExitCode;
  }
}
`;

export function installClaudeStub(dir: string, scripts: ClaudeStubScripts): void {
  if (process.platform !== 'win32') {
    const stub = join(dir, 'claude');
    writeFileSync(stub, `#!/bin/sh\n${scripts.posix}\n`);
    chmodSync(stub, 0o755);
    return;
  }
  writeFileSync(join(dir, 'stub.cmd'), `@echo off\r\n${scripts.win32}\r\n`);
  const source = join(dir, 'stub.cs');
  writeFileSync(source, LAUNCHER);
  const csc = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(csc, ['/nologo', `/out:${join(dir, 'claude.exe')}`, source], { stdio: 'ignore' });
}
