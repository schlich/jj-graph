// Vite's `?inline` CSS import, as gui.tsx uses it.
declare module "*.css?inline" {
  const css: string
  export default css
}

// The part of Bun's API the workflow collectors (workflow/collect.ts) use:
// the server part runs in OpenCode's Bun runtime.
declare const Bun: {
  spawn(
    command: readonly string[],
    options?: {
      readonly cwd?: string
      readonly env?: Record<string, string | undefined>
      readonly stdin?: "ignore" | "pipe" | Response
      readonly stdout?: "ignore" | "pipe"
      readonly stderr?: "ignore" | "pipe"
    },
  ): {
    readonly stdout: ReadableStream<Uint8Array> | number | undefined
    readonly stderr: ReadableStream<Uint8Array> | number | undefined
    readonly exited: Promise<number>
    kill(): void
    unref(): void
  }
}
