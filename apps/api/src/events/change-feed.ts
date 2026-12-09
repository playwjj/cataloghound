import { Global, Inject, Injectable, Module } from '@nestjs/common';
import type { Executor } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';

/**
 * Change feed: an append-only list of domain events written in the same
 * transaction as the change itself (transactional outbox). Channel sync reads
 * it with a per-connection cursor; outbound webhooks read it with their own.
 */
export const TOPICS = {
  productPublished: 'product.published',
  productArchived: 'product.archived',
  productRestored: 'product.restored',
  inventoryChanged: 'inventory.changed',
  priceChanged: 'price.changed',
  metafieldChanged: 'metafield.changed',
  orderCreated: 'order.created',
  orderUpdated: 'order.updated',
  customerCreated: 'customer.created',
  customerUpdated: 'customer.updated',
  collectionChanged: 'collection.changed',
  /** Products got linked to a connection (push / link); objectId is the connection. Internal, not a webhook topic. */
  channelProductsLinked: 'channel.products_linked',
} as const;
export type Topic = (typeof TOPICS)[keyof typeof TOPICS];

export interface ChangeEvent {
  id: number;
  topic: string;
  objectType: string;
  objectId: string;
  createdAt: Date;
}

@Injectable()
export class ChangeFeed {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async emit(executor: Executor, topic: Topic, objectType: string, objectIds: string[]) {
    const ids = [...new Set(objectIds)];
    if (!ids.length) return;
    const now = new Date();
    await executor
      .insertInto('change_events')
      .values(ids.map((id) => ({ topic, object_type: objectType, object_id: id, created_at: now })))
      .execute();
  }

  async after(cursor: number, limit = 1000): Promise<ChangeEvent[]> {
    const rows = await this.db
      .selectFrom('change_events')
      .selectAll()
      .where('id', '>', cursor)
      .orderBy('id')
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      id: Number(r.id),
      topic: r.topic,
      objectType: r.object_type,
      objectId: r.object_id,
      createdAt: r.created_at,
    }));
  }

  async head(): Promise<number> {
    const r = await this.db
      .selectFrom('change_events')
      .select((eb) => eb.fn.max('id').as('m'))
      .executeTakeFirst();
    return Number(r?.m ?? 0);
  }
}

@Global()
@Module({ providers: [ChangeFeed], exports: [ChangeFeed] })
export class ChangeFeedModule {}
