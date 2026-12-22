/** Only the executable search path is shared with the gateway, never its keys, proxies or settings. */
export function memberCliEnv(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home, PATH: process.env.PATH, TMPDIR: home,
    CLAUDE_CODE_SAFE_MODE: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

// Claude can write refreshed credentials until the process exits, even after its last reply.
const running = new Map<string, number>();

export function trackMemberCli(directory: string, exit: Promise<unknown>): void {
  running.set(directory, (running.get(directory) ?? 0) + 1);
  const release = () => {
    const left = running.get(directory)! - 1;
    if (left) running.set(directory, left);
    else running.delete(directory);
  };
  void exit.then(release, release);
}

export function memberCliBusy(directory: string): boolean {
  return running.has(directory);
}
