import type {
  Db,
  Document,
  Filter,
  FindOptions,
  InsertOneResult,
  OptionalUnlessRequiredId,
  UpdateFilter,
  UpdateResult
} from "mongodb";
import { COLLECTIONS, GLOBAL_ONLY_COLLECTIONS, type CollectionName } from "@bizora/shared";

/**
 * Ironclad Multi-Tenant Database Layer (PRD Section 11 & 12).
 *
 * Every tenant-scoped operation MUST go through `TenantRepository.forClient(db, clientId)`.
 * `client_id` is always injected server-side into filters and inserted documents,
 * stripping/overriding any untrusted `client_id` from user payloads.
 */
export class TenantRepository {
  private readonly db: Db;
  public readonly clientId: string;

  private constructor(db: Db, clientId: string) {
    if (!clientId || !clientId.trim()) {
      throw new Error("TenantRepository requires a non-empty server-validated clientId");
    }
    this.db = db;
    this.clientId = clientId.trim();
  }

  static forClient(db: Db, clientId: string): TenantRepository {
    return new TenantRepository(db, clientId);
  }

  private assertTenantCollection(collection: CollectionName): void {
    if (GLOBAL_ONLY_COLLECTIONS.has(collection)) {
      throw new Error(`Collection "${collection}" is global-only and cannot be accessed via TenantRepository`);
    }
  }

  private scopedFilter<T extends Document>(filter: Filter<T> = {}): Filter<T> {
    return {
      ...filter,
      client_id: this.clientId
    } as Filter<T>;
  }

  async find<T extends Document = Document>(
    collection: CollectionName,
    filter: Filter<T> = {},
    options?: FindOptions<T>
  ): Promise<T[]> {
    this.assertTenantCollection(collection);
    return this.db
      .collection<T>(collection)
      .find(this.scopedFilter(filter), options)
      .toArray() as Promise<T[]>;
  }

  async findOne<T extends Document = Document>(
    collection: CollectionName,
    filter: Filter<T> = {}
  ): Promise<T | null> {
    this.assertTenantCollection(collection);
    return this.db
      .collection<T>(collection)
      .findOne(this.scopedFilter(filter)) as Promise<T | null>;
  }

  async insertOne<T extends Document = Document>(
    collection: CollectionName,
    doc: Omit<T, "client_id">
  ): Promise<InsertOneResult<T>> {
    this.assertTenantCollection(collection);
    const now = new Date();
    const record = {
      ...doc,
      client_id: this.clientId,
      created_at: (doc as Record<string, unknown>).created_at ?? now,
      updated_at: now
    } as unknown as OptionalUnlessRequiredId<T>;
    return this.db.collection<T>(collection).insertOne(record);
  }

  async updateOne<T extends Document = Document>(
    collection: CollectionName,
    filter: Filter<T>,
    update: UpdateFilter<T>
  ): Promise<UpdateResult<T>> {
    this.assertTenantCollection(collection);
    return this.db.collection<T>(collection).updateOne(this.scopedFilter(filter), update);
  }

  async count(collection: CollectionName, filter: Filter<Document> = {}): Promise<number> {
    this.assertTenantCollection(collection);
    return this.db.collection(collection).countDocuments(this.scopedFilter(filter));
  }

  /**
   * Scoped RAG retrieval helper (PRD Section 11):
   * Hard-capped at max 5 passages, strictly scoped to this client + global handler playbooks.
   */
  async searchKnowledgePassages(query: string, maxLimit = 5): Promise<Document[]> {
    const safeLimit = Math.min(Math.max(1, maxLimit), 5);
    const terms = query
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 2)
      .slice(0, 6);

    const baseScope: Filter<Document> = {
      $or: [
        { client_id: this.clientId, scope: "client" },
        { client_id: null, scope: "global" }
      ]
    };

    if (terms.length === 0) {
      return this.db
        .collection(COLLECTIONS.knowledgeChunks)
        .find(baseScope, { projection: { vector: 0 } })
        .sort({ created_at: -1 })
        .limit(safeLimit)
        .toArray();
    }

    const regex = new RegExp(terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");
    return this.db
      .collection(COLLECTIONS.knowledgeChunks)
      .find(
        {
          $and: [baseScope, { chunk_text: regex }]
        },
        { projection: { vector: 0 } }
      )
      .sort({ created_at: -1 })
      .limit(safeLimit)
      .toArray();
  }
}
