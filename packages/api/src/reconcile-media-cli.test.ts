import { expect, it } from "vitest";
import { PgTargetError } from "@my-tuums/db/target";
import { reconcileMediaFailure, reconcileMediaOptions } from "../scripts/reconcile-media.js";
import { MediaReconcileRefusedError } from "./reconcile-media.js";

it("parses --force only when given, next to the environment flags", () => {
  expect(reconcileMediaOptions([])).toEqual({ environment: "local", remote: false, force: false });
  expect(reconcileMediaOptions(["--force"])).toMatchObject({ environment: "local", force: true });
  expect(reconcileMediaOptions(["--remote", "--environment=preview", "--force"])).toEqual({
    environment: "preview",
    remote: true,
    force: true,
  });
  expect(() => reconcileMediaOptions(["--forse"])).toThrow();
});

it("reports a refusal with the way past it, and any other failure without detail", () => {
  expect(reconcileMediaFailure(new MediaReconcileRefusedError(40, 30))).toMatch(
    /30 of 40.*Nothing was deleted.*--force/,
  );
  expect(reconcileMediaFailure(new PgTargetError("Wrong target."))).toBe("Wrong target.");
  expect(reconcileMediaFailure(new Error("connection string with secrets"))).not.toMatch(/secrets/);
});
