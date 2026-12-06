import { ConvexHttpClient } from "convex/browser";
import type { FunctionReference, FunctionReturnType, FunctionType } from "convex/server";

// convex/_generated lives outside src/; this is the only Folder source file
// that names generated Convex references.
import { api } from "../../../convex/_generated/api";
import {
  boundedReplicaCalls,
  ConvexFolderReplica,
  type ConvexReplicaCalls,
  type ConvexWirePullResponse,
  type ConvexWirePushResponse,
} from "./convex-replica";
import type { CollectionReplicaRemote } from "./replica";

type Assignable<Source, Target> = Source extends Target ? true : false;

const ASSERT_PUSH: Assignable<
  FunctionReturnType<typeof api.folderReplica.push>,
  ConvexWirePushResponse
> = true;
const ASSERT_PULL: Assignable<
  FunctionReturnType<typeof api.folderReplica.pull>,
  ConvexWirePullResponse
> = true;
void ASSERT_PUSH;
void ASSERT_PULL;

function isFunctionReference<Type extends FunctionType>(
  value: unknown,
): value is FunctionReference<Type> {
  return (
    typeof value === "string" ||
    (typeof value === "object" && value !== null) ||
    typeof value === "function"
  );
}

/**
 * One Convex call may take at most this long. Well under Chrome's MV3 worker
 * lifetime, so a stalled endpoint ends the sync as "offline" instead of the
 * worker dying mid-reply.
 */
const REPLICA_CALL_TIMEOUT_MS = 20_000;

/** Builds the MV3-safe HTTP client for one configured personal Convex replica. */
export function buildConvexFolderReplica(cfg: {
  url: string;
  deviceKey: string;
}): CollectionReplicaRemote {
  const http = new ConvexHttpClient(cfg.url);
  const calls: ConvexReplicaCalls = {
    mutation: (ref, args) => {
      if (!isFunctionReference<"mutation">(ref))
        throw new TypeError("Expected a mutation reference.");
      return http.mutation(ref, args);
    },
    query: (ref, args) => {
      if (!isFunctionReference<"query">(ref)) throw new TypeError("Expected a query reference.");
      return http.query(ref, args);
    },
  };
  return new ConvexFolderReplica(
    boundedReplicaCalls(calls, REPLICA_CALL_TIMEOUT_MS),
    api.folderReplica,
    cfg.deviceKey,
  );
}
