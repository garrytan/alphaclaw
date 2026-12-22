import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  clearTelegramDiscoveryImport,
  fetchTelegramDiscoveryImport,
  importTelegramDiscoverySnapshot,
} from "../../lib/api/telegram-discovery-import.js";
import { describeFileRefusal, kImportPageSize, kTopicsPageSize, parseSnapshotText } from "./discovery-import-model.js";

const kInitialState = {
  open: false,
  file: null,
  fileError: "",
  importing: false,
  importError: null,
  importResult: null,
  loading: true,
  loaded: false,
  data: null,
  listError: null,
  q: "",
  page: 1,
  topics: {},
  clearing: false,
  clearError: null,
  notice: "",
};

export const useDiscoveryImport = ({ accountId = "default" } = {}) => {
  const [state, setState] = useState(kInitialState);
  const listRequestRef = useRef(0);
  const fileRequestRef = useRef(0);
  const topicRequestsRef = useRef({});
  const queryRef = useRef({ q: "", page: 1 });
  const busyRef = useRef({ importing: false, clearing: false });
  const patch = (next) => setState((current) => ({ ...current, ...next }));

  const load = useCallback(
    ({ q = queryRef.current.q, page = queryRef.current.page } = {}) => {
      const request = ++listRequestRef.current;
      queryRef.current = { q, page };
      patch({ loading: true, q, page });
      return fetchTelegramDiscoveryImport({ accountId, q: q.trim(), page, pageSize: kImportPageSize, topicsPageSize: 0 })
        .then((data) => {
          if (request !== listRequestRef.current) return;
          patch({ loading: false, loaded: true, data, listError: null });
        })
        .catch((error) => {
          if (request !== listRequestRef.current) return;
          patch({ loading: false, listError: error });
        });
    },
    [accountId],
  );

  useEffect(() => {
    queryRef.current = { q: "", page: 1 };
    topicRequestsRef.current = {};
    setState(kInitialState);
    load({ q: "", page: 1 });
    return () => {
      listRequestRef.current += 1;
      fileRequestRef.current += 1;
    };
  }, [accountId]);

  const chooseFile = (file) => {
    const request = ++fileRequestRef.current;
    if (!file) {
      patch({ file: null, fileError: "", importError: null });
      return Promise.resolve();
    }
    const refusal = describeFileRefusal(file);
    if (refusal) {
      patch({ file: null, fileError: refusal, importError: null });
      return Promise.resolve();
    }
    return Promise.resolve()
      .then(() => file.text())
      .then((text) => {
        if (request !== fileRequestRef.current) return;
        const parsed = parseSnapshotText(text);
        patch(
          parsed.error
            ? { file: null, fileError: parsed.error, importError: null }
            : { file: { name: String(file.name || "directory file"), size: Number(file.size) || 0, snapshot: parsed.snapshot }, fileError: "", importError: null },
        );
      })
      .catch(() => {
        if (request !== fileRequestRef.current) return;
        patch({ file: null, fileError: "This file could not be read in the browser. Nothing was sent. Choose it again.", importError: null });
      });
  };

  const runImport = async () => {
    if (busyRef.current.importing) return;
    if (!state.file) {
      patch({ fileError: state.fileError || describeFileRefusal(null) });
      return;
    }
    busyRef.current.importing = true;
    patch({ importing: true, importError: null, importResult: null, notice: "" });
    try {
      const result = await importTelegramDiscoverySnapshot({ accountId, snapshot: state.file.snapshot });
      topicRequestsRef.current = {};
      patch({ importing: false, importResult: result, file: null, open: false, topics: {} });
      busyRef.current.importing = false;
      await load({ q: "", page: 1 });
    } catch (error) {
      busyRef.current.importing = false;
      patch({ importing: false, importError: error });
    }
  };

  const loadTopics = (chatId, grantId, page = 1) => {
    const key = String(chatId);
    const request = (topicRequestsRef.current[key] || 0) + 1;
    topicRequestsRef.current[key] = request;
    const setTopic = (next) =>
      setState((current) => ({ ...current, topics: { ...current.topics, [key]: { ...(current.topics[key] || {}), ...next } } }));
    setTopic({ open: true, loading: true, error: null });
    return fetchTelegramDiscoveryImport({ accountId, chatId: key, grantId, topicsPage: page, topicsPageSize: kTopicsPageSize })
      .then((data) => {
        if (request !== topicRequestsRef.current[key]) return;
        const item = (data?.items || []).find((entry) => String(entry.chatId) === key) || null;
        if (!item) throw new Error("This forum is no longer in the imported names.");
        setTopic({ loading: false, error: null, items: item.topics || [], pagination: item.topicsPagination || null });
      })
      .catch((error) => {
        if (request !== topicRequestsRef.current[key]) return;
        setTopic({ loading: false, error });
      });
  };

  const toggleTopics = (chatId, grantId) => {
    const key = String(chatId);
    if (state.topics[key]?.open) {
      topicRequestsRef.current[key] = (topicRequestsRef.current[key] || 0) + 1;
      setState((current) => ({ ...current, topics: { ...current.topics, [key]: { ...current.topics[key], open: false, loading: false } } }));
      return Promise.resolve();
    }
    return loadTopics(key, grantId, state.topics[key]?.pagination?.page || 1);
  };

  const clear = async () => {
    if (busyRef.current.clearing) return;
    busyRef.current.clearing = true;
    patch({ clearing: true, clearError: null });
    try {
      const result = await clearTelegramDiscoveryImport({ accountId });
      topicRequestsRef.current = {};
      patch({ clearing: false, notice: String(result?.notice || "Imported names cleared."), importResult: null, topics: {} });
      busyRef.current.clearing = false;
      await load({ q: "", page: 1 });
    } catch (error) {
      busyRef.current.clearing = false;
      patch({ clearing: false, clearError: error });
    }
  };

  return {
    ...state,
    setOpen: (open) => patch({ open: Boolean(open) }),
    chooseFile,
    runImport,
    search: (q) => load({ q: String(q ?? ""), page: 1 }),
    goToPage: (page) => load({ page }),
    retry: () => load(),
    toggleTopics,
    loadTopics,
    clear,
  };
};
