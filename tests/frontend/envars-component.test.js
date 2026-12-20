import { beforeEach, describe, expect, it, vi } from "vitest";

// Minimal hook harness (same pattern as team-tab-component.test.js): hook
// state lives in per-call-index slots so component functions can be invoked
// directly without a DOM renderer. Effects are collected, not run.
vi.mock("preact/hooks", () => {
  const harness = { slots: [], cursor: 0, effects: [] };
  harness.beginRender = () => {
    harness.cursor = 0;
    harness.effects = [];
  };
  harness.reset = () => {
    harness.slots = [];
    harness.cursor = 0;
    harness.effects = [];
  };
  const useState = (initialValue) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) {
      harness.slots[index] =
        typeof initialValue === "function" ? initialValue() : initialValue;
    }
    const setState = (next) => {
      harness.slots[index] =
        typeof next === "function" ? next(harness.slots[index]) : next;
    };
    return [harness.slots[index], setState];
  };
  const useRef = (initialValue = null) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) {
      harness.slots[index] = { current: initialValue };
    }
    return harness.slots[index];
  };
  const useMemo = (factory) => factory();
  const useCallback = (fn) => fn;
  const useEffect = (effect) => {
    harness.effects.push(effect);
  };
  return { useState, useRef, useMemo, useCallback, useEffect, __harness: harness };
});

vi.mock("../../lib/public/js/lib/api.js", () => ({
  fetchEnvVars: vi.fn(),
  patchEnvVars: vi.fn(),
  saveEnvVars: vi.fn(),
  fetchOpenclawCapabilities: vi.fn(),
}));

vi.mock("../../lib/public/js/components/toast.js", () => ({
  showToast: vi.fn(),
  ToastContainer: () => null,
}));

vi.mock("../../lib/public/js/hooks/use-cached-fetch.js", () => ({
  useCachedFetch: vi.fn(),
}));

import fs from "node:fs";
import path from "node:path";
import * as preactHooks from "preact/hooks";
import { useCachedFetch } from "../../lib/public/js/hooks/use-cached-fetch.js";
import { ActionButton } from "../../lib/public/js/components/action-button.js";
import { InlineErrorChip } from "../../lib/public/js/components/inline-error-chip.js";
import { PaneShell } from "../../lib/public/js/components/pane-shell.js";
import { Envars, computeEnvVarChanges } from "../../lib/public/js/components/envars.js";
import { EnvarsStaleProcesses } from "../../lib/public/js/components/envars-stale-processes.js";
import { patchEnvVars } from "../../lib/public/js/lib/api.js";
import { showToast } from "../../lib/public/js/components/toast.js";

const harness = preactHooks.__harness;

const expandTree = (node) => {
  if (node == null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expandTree);
  const out = { type: node.type, props: { ...(node.props || {}) } };
  if (typeof node.type === "function") {
    try {
      out.rendered = expandTree(node.type(node.props || {}));
    } catch {
      out.rendered = null;
    }
  }
  if (out.props.children !== undefined) {
    out.props = { ...out.props, children: expandTree(out.props.children) };
  }
  return out;
};

const collectNodes = (node, out = []) => {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  out.push(node);
  if (node.props) collectNodes(node.props.children, out);
  if (node.rendered) collectNodes(node.rendered, out);
  return out;
};

const findAllByType = (tree, type) =>
  collectNodes(tree).filter((vnode) => vnode.type === type);

const renderEnvars = () => {
  harness.beginRender();
  return expandTree(Envars({}));
};

describe("frontend/envars component", () => {
  beforeEach(() => {
    harness.reset();
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("renders an inline error card with Retry when the page load fails with nothing to show", async () => {
    const error = new Error("env fetch failed");
    const refresh = vi.fn(async () => {
      throw error;
    });
    useCachedFetch.mockReturnValue({ data: null, error, loading: false, refresh });

    const tree = renderEnvars();
    // PaneShell body vnodes are reachable via both props.children and the
    // rendered output, so assert presence rather than an exact count.
    const chips = findAllByType(tree, InlineErrorChip);
    expect(chips.length).toBeGreaterThan(0);
    expect(chips[0].props.headline).toBe("Couldn't load environment variables.");
    expect(chips[0].props.error).toBe(error);

    await chips[0].props.onRetry();
    expect(refresh).toHaveBeenCalledWith({ force: true });
  });

  it("keeps the loading state (not the error card) while the first load is in flight", () => {
    useCachedFetch.mockReturnValue({
      data: null,
      error: null,
      loading: true,
      refresh: vi.fn(),
    });
    const tree = renderEnvars();
    expect(findAllByType(tree, InlineErrorChip).length).toBe(0);
  });

  it("Open Secrets opens the launcher's secrets target synchronously — no fetch", () => {
    const openSpy = vi.fn();
    const fetchSpy = vi.fn();
    vi.stubGlobal("window", { open: openSpy });
    vi.stubGlobal("fetch", fetchSpy);
    try {
      // One mock serves both useCachedFetch callers: the env payload for the
      // page and the capabilities payload that gates the banner.
      useCachedFetch.mockReturnValue({
        data: {
          vars: [],
          reservedKeys: [],
          capabilities: { secretsStore: true },
        },
        error: null,
        loading: false,
        refresh: vi.fn(),
      });

      const tree = renderEnvars();
      const openSecrets = collectNodes(tree).find(
        (vnode) =>
          vnode.type === "button" &&
          JSON.stringify(vnode.props.children || "").includes("Open Secrets"),
      );
      expect(openSecrets).toBeTruthy();

      openSecrets.props.onclick();
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).toHaveBeenCalledWith(
        "/gateway/launch?to=secrets",
        "_blank",
        "noopener",
      );
      // The launcher 302 carries the token server-side — the click never
      // fetches a dashboard URL first.
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("after a save, warns once per skipped key and lists the processes still holding the old values", async () => {
    const payload = { vars: [{ key: "FOO", value: "1", label: "FOO", group: "custom", hint: "", source: "env_file", editable: true }], reservedKeys: [] };
    useCachedFetch.mockReturnValue({ data: payload, error: null, loading: false, refresh: vi.fn(async () => payload) });
    const staleProcesses = {
      available: true,
      stale: [{ key: "FOO", processes: [
        { pid: 101, command: "openclaw", gateway: true, state: "differs" },
        { pid: 202, command: "worker.js", gateway: false, state: "differs" },
      ] }],
    };
    patchEnvVars.mockResolvedValue({
      ok: true,
      changed: true,
      restartRequired: true,
      skipped: [{ key: "PORT", warning: "PORT is reserved and was not saved." }],
      staleProcesses,
    });

    renderEnvars();
    for (const effect of [...harness.effects]) {
      try {
        effect?.();
      } catch {}
    }
    let tree = renderEnvars();
    const keyInput = collectNodes(tree).find(
      (vnode) => vnode.type === "input" && vnode.props.placeholder === "KEY",
    );
    const valueInput = collectNodes(tree).find(
      (vnode) => vnode.type === "input" && vnode.props.placeholder === "value",
    );
    (keyInput.props.oninput || keyInput.props.onInput)({ target: { value: "FOO" } });
    (valueInput.props.oninput || valueInput.props.onInput)({ target: { value: "2" } });
    tree = renderEnvars();
    collectNodes(tree)
      .find(
        (vnode) =>
          vnode.type === "button" &&
          JSON.stringify(vnode.props.children || "").includes("+ Add"),
      )
      .props.onclick();
    tree = renderEnvars();
    const save = findAllByType(tree, ActionButton).find((vnode) => vnode.props.idleLabel === "Save changes");
    await save.props.onClick();
    expect(patchEnvVars).toHaveBeenCalledWith([{ key: "FOO", value: "2" }]);
    expect(showToast).toHaveBeenCalledWith("PORT is reserved and was not saved.", "warning");

    tree = renderEnvars();
    const panels = findAllByType(tree, EnvarsStaleProcesses);
    expect(panels.length).toBeGreaterThan(0);
    expect(panels[0].props.report).toEqual(staleProcesses);
    const text = JSON.stringify(panels[0].rendered);
    expect(text).toContain("FOO");
    expect(text).toContain("gateway openclaw (pid 101, old value)");
    expect(text).toContain("worker.js (pid 202, old value)");

    panels[0].props.onDismiss();
    tree = renderEnvars();
    expect(findAllByType(tree, EnvarsStaleProcesses)[0].props.report).toBe(null);
  });

  it("renders nothing when no process is stale or the scan is unavailable", () => {
    expect(EnvarsStaleProcesses({ report: null })).toBe(null);
    expect(EnvarsStaleProcesses({ report: { available: true, stale: [] } })).toBe(null);
    expect(EnvarsStaleProcesses({ report: { available: false, reason: "no_proc" } })).toBe(null);
  });

  it("surfaces a Cancel/reload failure inline near the actions and clears it on the next attempt", async () => {
    const error = new Error("reload failed");
    const refresh = vi.fn(async () => {
      throw error;
    });
    useCachedFetch.mockReturnValue({
      data: { vars: [], reservedKeys: [] },
      error: null,
      loading: false,
      refresh,
    });

    let tree = renderEnvars();
    expect(findAllByType(tree, InlineErrorChip).length).toBe(0);
    const cancel = findAllByType(tree, ActionButton).find(
      (vnode) => vnode.props.idleLabel === "Cancel",
    );
    expect(cancel).toBeTruthy();

    await cancel.props.onClick();
    tree = renderEnvars();
    const chips = findAllByType(tree, InlineErrorChip);
    expect(chips.length).toBeGreaterThan(0);
    expect(chips[0].props.headline).toContain(
      "Couldn't reload environment variables",
    );
    expect(chips[0].props.error).toBe(error);

    refresh.mockImplementation(async () => ({ vars: [], reservedKeys: [] }));
    await cancel.props.onClick();
    tree = renderEnvars();
    expect(findAllByType(tree, InlineErrorChip).length).toBe(0);
  });
  it("editing an existing key's value copies the row — the cached /api/env object is never mutated (F164)", async () => {
    const cachedRow = {
      key: "FOO",
      value: "1",
      label: "FOO",
      group: "custom",
      hint: "",
      source: "env_file",
      editable: true,
    };
    const cached = { vars: [cachedRow], reservedKeys: [], capabilities: { secretsStore: false } };
    useCachedFetch.mockReturnValue({
      data: cached,
      error: null,
      loading: false,
      refresh: vi.fn(async () => cached),
    });

    renderEnvars();
    // The payload-apply effect seeds `vars` from the cached rows.
    for (const effect of [...harness.effects]) {
      try {
        effect?.();
      } catch {}
    }
    let tree = renderEnvars();
    const keyInput = collectNodes(tree).find(
      (vnode) => vnode.type === "input" && vnode.props.placeholder === "KEY",
    );
    const valueInput = collectNodes(tree).find(
      (vnode) => vnode.type === "input" && vnode.props.placeholder === "value",
    );
    expect(keyInput).toBeTruthy();
    expect(valueInput).toBeTruthy();
    // htm lowercases the input handler name on plain elements.
    (keyInput.props.oninput || keyInput.props.onInput)({ target: { value: "FOO" } });
    (valueInput.props.oninput || valueInput.props.onInput)({ target: { value: "2" } });

    tree = renderEnvars();
    const addButton = collectNodes(tree).find(
      (vnode) =>
        vnode.type === "button" &&
        JSON.stringify(vnode.props.children || "").includes("+ Add"),
    );
    expect(addButton).toBeTruthy();
    addButton.props.onclick();

    tree = renderEnvars();
    // The draft shows the new value...
    expect(collectNodes(tree).some((vnode) => vnode.props?.value === "2")).toBe(true);
    // ...while the cached row (what a remount re-reads) still holds the saved one.
    expect(cachedRow.value).toBe("1");
    expect(cached.vars[0]).toBe(cachedRow);
  });
  it("names a deployment-only key and where to set it when it is typed into Add (ALPH-73)", () => {
    const payload = { vars: [], reservedKeys: ["NPM_TOKEN", "PORT"], deploymentOnlyKeys: ["NPM_TOKEN"] };
    useCachedFetch.mockReturnValue({ data: payload, error: null, loading: false, refresh: vi.fn(async () => payload) });
    renderEnvars();
    for (const effect of [...harness.effects]) {
      try {
        effect?.();
      } catch {}
    }
    const add = (key) => {
      let tree = renderEnvars();
      const keyInput = collectNodes(tree).find((vnode) => vnode.type === "input" && vnode.props.placeholder === "KEY");
      (keyInput.props.oninput || keyInput.props.onInput)({ target: { value: key } });
      tree = renderEnvars();
      collectNodes(tree)
        .find((vnode) => vnode.type === "button" && JSON.stringify(vnode.props.children || "").includes("+ Add"))
        .props.onclick();
    };
    add("NPM_TOKEN");
    expect(showToast).toHaveBeenLastCalledWith("NPM_TOKEN is deployment-only: set it in the deployment environment, not here", "error");
    add("PORT");
    expect(showToast).toHaveBeenLastCalledWith("Reserved var can't be added: PORT", "error");
  });

  it("computeEnvVarChanges sends only edited, added, and explicitly deleted keys so untouched/concurrent keys are never clobbered", () => {
    const baseline = [
      { key: "OPENAI_API_KEY", value: "sk-1", editable: true },
      { key: "BRAVE_API_KEY", value: "", editable: true },
      { key: "CUSTOM_KEEP", value: "same", editable: true },
      { key: "CUSTOM_EDIT", value: "old", editable: true },
      { key: "CUSTOM_DEL", value: "bye", editable: true },
    ];
    const current = [
      { key: "OPENAI_API_KEY", value: "sk-1", editable: true },
      { key: "BRAVE_API_KEY", value: "", editable: true },
      { key: "CUSTOM_KEEP", value: "same", editable: true },
      { key: "CUSTOM_EDIT", value: "new", editable: true },
      { key: "CUSTOM_ADD", value: "fresh", editable: true },
    ];
    expect(computeEnvVarChanges(baseline, current)).toEqual([
      { key: "CUSTOM_EDIT", value: "new" },
      { key: "CUSTOM_ADD", value: "fresh" },
      { key: "CUSTOM_DEL", delete: true },
    ]);
  });

  it("renders full long environment variable names without truncation classes on wide PaneShell", () => {
    const longKeys = [
      "ACME_PROVIDER_API_VERSION",
      "ACME_PROVIDER_DEPLOYMENT_NAME",
      "STORAGE_SERVICE_APPLICATION_KEY",
      "STORAGE_SERVICE_APPLICATION_KEY_ID",
      "VERY_LONG_CUSTOM_INTEGRATION_WEBHOOK_SIGNING_SECRET_KEY_V2",
    ];
    const payload = {
      vars: longKeys.map((key) => ({
        key,
        value: "example-value",
        label: key,
        group: "custom",
        hint: "",
        source: "env_file",
        editable: true,
      })),
      reservedKeys: [],
      deploymentOnlyKeys: [],
    };
    useCachedFetch.mockReturnValue({
      data: payload,
      error: null,
      loading: false,
      refresh: vi.fn(async () => payload),
    });

    renderEnvars();
    for (const effect of [...harness.effects]) {
      try {
        effect?.();
      } catch {}
    }
    const tree = renderEnvars();
    const nodes = collectNodes(tree);

    const shells = findAllByType(tree, PaneShell);
    expect(shells.length).toBeGreaterThan(0);
    for (const shell of shells) {
      expect(shell.props.wide).toBe(true);
    }

    const forbiddenClasses = new Set([
      "truncate",
      "text-ellipsis",
      "overflow-hidden",
      "whitespace-nowrap",
    ]);
    const codeNodes = nodes.filter(
      (vnode) =>
        vnode.type === "code" &&
        typeof vnode.props?.children === "string" &&
        longKeys.includes(vnode.props.children),
    );
    const renderedKeys = new Set(codeNodes.map((vnode) => vnode.props.children));
    for (const key of longKeys) {
      expect(renderedKeys.has(key)).toBe(true);
    }
    for (const codeNode of codeNodes) {
      const classes = String(codeNode.props?.class || codeNode.props?.className || "")
        .split(/\s+/)
        .filter(Boolean);
      expect(classes).toContain("ac-env-row-name");
      for (const cls of classes) {
        expect(forbiddenClasses.has(cls)).toBe(false);
      }
    }

    const addRow = nodes.find((vnode) =>
      String(vnode.props?.class || "").split(/\s+/).includes("ac-env-add-row"),
    );
    expect(addRow).toBeTruthy();
    const addKeyCol = nodes.find((vnode) =>
      String(vnode.props?.class || "").split(/\s+/).includes("ac-env-add-key"),
    );
    expect(addKeyCol).toBeTruthy();
    const addKeyColClasses = String(addKeyCol.props?.class || "").split(/\s+/);
    expect(addKeyColClasses).not.toContain("sm:w-[200px]");
    const keyInput = nodes.find(
      (vnode) => vnode.type === "input" && vnode.props?.placeholder === "KEY",
    );
    expect(keyInput).toBeTruthy();
    const keyInputClasses = String(keyInput.props?.class || "").split(/\s+/);
    expect(keyInputClasses).toContain("w-full");
    expect(keyInputClasses).not.toContain("sm:w-[200px]");
  });

  it("keeps wide PaneShell in loading and error states so layout does not jump", () => {
    useCachedFetch.mockReturnValue({
      data: null,
      error: null,
      loading: true,
      refresh: vi.fn(),
    });
    const loadingShells = findAllByType(renderEnvars(), PaneShell);
    expect(loadingShells.length).toBeGreaterThan(0);
    expect(loadingShells[0].props.wide).toBe(true);

    harness.reset();
    useCachedFetch.mockReturnValue({
      data: null,
      error: new Error("load failed"),
      loading: false,
      refresh: vi.fn(),
    });
    const errorShells = findAllByType(renderEnvars(), PaneShell);
    expect(errorShells.length).toBeGreaterThan(0);
    expect(errorShells[0].props.wide).toBe(true);
  });

  it("wraps long stale-process environment variable names without clipping", () => {
    const staleNames = [
      "VERY_LONG_CUSTOM_INTEGRATION_WEBHOOK_SIGNING_HEADER_NAME_V2",
    ];
    const tree = expandTree(
      EnvarsStaleProcesses({
        report: {
          available: true,
          stale: staleNames.map((key) => ({
            key,
            processes: [{ pid: 4242, command: "node", gateway: true, state: "differs" }],
          })),
        },
        onDismiss: vi.fn(),
      }),
    );
    const keySpan = collectNodes(tree).find(
      (vnode) => vnode.type === "span" && vnode.props?.children === staleNames[0],
    );
    expect(keySpan).toBeTruthy();
    const classes = String(keySpan.props?.class || "").split(/\s+/).filter(Boolean);
    expect(classes).toContain("ac-env-row-name");
    expect(classes).not.toContain("truncate");
    expect(classes).not.toContain("whitespace-nowrap");
  });

  it("keeps env row CSS wrapping instead of fixed-width clipping", () => {
    const css = fs.readFileSync(
      path.join(process.cwd(), "lib/public/css/shell.css"),
      "utf8",
    );
    const nameBlock = css.match(/\.ac-env-row-name\s*\{[^}]*\}/);
    expect(nameBlock).toBeTruthy();
    expect(nameBlock[0]).toMatch(/overflow-wrap:\s*anywhere/);
    expect(nameBlock[0]).not.toMatch(/text-overflow:\s*ellipsis/);
    expect(nameBlock[0]).not.toMatch(/white-space:\s*nowrap/);
    expect(css).not.toMatch(/\.ac-env-row-key\s*\{[^}]*width:\s*200px/);
    expect(css).toMatch(/\.ac-env-row,\s*\.ac-env-add-row\s*\{[^}]*display:\s*grid/);
    const mediaBlocks = [];
    const mediaRe = /@media\s*\(max-width:\s*767px\)\s*\{/g;
    let match;
    while ((match = mediaRe.exec(css))) {
      let depth = 1;
      let idx = match.index + match[0].length;
      while (idx < css.length && depth > 0) {
        if (css[idx] === "{") depth += 1;
        else if (css[idx] === "}") depth -= 1;
        idx += 1;
      }
      mediaBlocks.push(css.slice(match.index + match[0].length, idx - 1));
    }
    expect(
      mediaBlocks.some((block) =>
        /\.ac-env-row,\s*\.ac-env-add-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/.test(
          block,
        ),
      ),
    ).toBe(true);
  });
});
