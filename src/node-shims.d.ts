declare module 'node:child_process' {
  export type ExecFileOptions = { timeout?: number; windowsHide?: boolean; maxBuffer?: number }
  export type ExecFileException = Error & { code?: string | number | null }
  export type ChildProcess = {
    on(event: 'error', listener: (error: unknown) => void): ChildProcess
    unref(): void
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void
  ): ChildProcess
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(
    path: string,
    data: string,
    encoding?: 'utf8' | { encoding?: 'utf8'; mode?: number }
  ): void
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  export function renameSync(oldPath: string, newPath: string): void
  export function chmodSync(path: string, mode: number): void
  export function statSync(path: string): { mtimeMs: number; isDirectory(): boolean }
  export function utimesSync(path: string, atime: Date | number, mtime: Date | number): void
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function join(...parts: string[]): string
  export function resolve(...parts: string[]): string
  export function isAbsolute(path: string): boolean
  export function dirname(path: string): string
  export function basename(path: string, ext?: string): string
}

declare module 'node:crypto' {
  export function createHash(algorithm: string): {
    update(data: string, encoding?: string): { digest(encoding: 'hex'): string }
  }
  export function randomUUID(): string
}
