import { useEffect, useState } from "preact/hooks";
import { kChannelCreateStatus } from "./model.js";
import {
  getChannelCreateOperation,
  isChannelCreateWatched,
  resetChannelCreate,
  startChannelCreate,
  subscribeChannelCreate,
} from "./store.js";

// The channel add in flight or waiting to be acknowledged, shared by every
// page that offers Add channel. `operation` stays set until reset().
export const useChannelCreateOperation = () => {
  const [operation, setOperation] = useState(getChannelCreateOperation);
  useEffect(() => {
    setOperation(getChannelCreateOperation());
    return subscribeChannelCreate(setOperation);
  }, []);
  return {
    operation,
    running: operation?.status === kChannelCreateStatus.RUNNING,
    start: startChannelCreate,
    reset: resetChannelCreate,
    isWatched: isChannelCreateWatched,
  };
};
