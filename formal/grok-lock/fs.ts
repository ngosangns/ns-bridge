// The file system that formal/grok-lock/src/turn.ts hands to the real lock.
// Each call is one request, so calls from two processes finish in every order.
import { request } from "tla-ts:io";
import type { LockIo } from "../../packages/cli/src/util/file-lock.ts";

type File = "none" | "fresh" | "stale";

// A crashed process left the lock behind.
let lock: File = "stale";
let guard: File = "none";
let holders = 0;

export const io: LockIo = {
  create: (path) =>
    request("create", () => {
      if (path === "auth.lock") {
        if (lock !== "none") return false;
        lock = "fresh";
        return true;
      }
      if (guard !== "none") return false;
      guard = "fresh";
      return true;
    }),
  isStale: (path) => request("stat", () => (path === "auth.lock" ? lock : guard) === "stale"),
  remove: (path) =>
    request("remove", () => {
      if (path === "auth.lock") lock = "none";
      else guard = "none";
    }),
  // The real wait ends after 20 s. Here a waiter may try for as long as it likes.
  wait: () => request("wait", () => true),
};

export const enter = () =>
  request("enter", () => {
    holders += 1;
  });

export const release = () =>
  request("release", () => {
    holders -= 1;
    lock = "none";
  });

export const holding = () => holders;
