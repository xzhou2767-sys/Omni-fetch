import { AppError } from "../../core/errors.js";

/** Preserve the tool's error classification while revoking cursors on observed authentication loss. */
export async function observeLoginRequired<T>(action: () => Promise<T>, revoke: () => Promise<void>): Promise<T> {
  try { return await action(); }
  catch (cause) {
    if (cause instanceof AppError && cause.code === "login_required") await revoke();
    throw cause;
  }
}
