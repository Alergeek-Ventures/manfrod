import type { Node } from "../db/schema.ts";
import { dateIsoInZone } from "../time.ts";

export const noteDate = (node: Pick<Node, "insertedAt" | "contentUpdatedAt">) => dateIsoInZone(node.contentUpdatedAt ?? node.insertedAt);
