import { applyDecorators, type Type } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiResponse } from '@nestjs/swagger';

/**
 * Response shapes for the OpenAPI document. These classes are documentation
 * only: services keep returning plain objects, and the shapes here mirror the
 * view functions (productView, orderView, jobView, ...). Keep them in sync
 * when a view changes.
 */

const DT = { type: 'string', format: 'date-time' } as const;
const DTN = { type: 'string', format: 'date-time', nullable: true } as const;
const SN = { type: 'string', nullable: true } as const;

// ------------------------------------------------------------------ errors

export class ApiErrorBodyView {
  @ApiProperty({ example: 'validation_failed' }) code: string;
  @ApiProperty({ example: 'Request validation failed' }) message: string;
  @ApiPropertyOptional({
    description:
      'Field messages (string array) for validation errors, or a structured object for domain errors (e.g. { missing: [...] } for 403).',
  })
  details?: unknown;
}

/** The uniform error body of every endpoint: { error: { code, message, details? } }. */
export class ApiErrorView {
  @ApiProperty({ type: ApiErrorBodyView }) error: ApiErrorBodyView;
}

/** Declare the standard error responses on a controller (or one operation). */
export const ApiErrorResponses = () =>
  applyDecorators(
    ApiResponse({ status: 400, type: ApiErrorView, description: 'Bad request (e.g. a request body that is not valid JSON)' }),
    ApiResponse({ status: 401, type: ApiErrorView, description: 'Authentication required' }),
    ApiResponse({ status: 403, type: ApiErrorView, description: 'Missing permission (details.missing lists the codes)' }),
    ApiResponse({ status: 404, type: ApiErrorView, description: 'Not found' }),
    ApiResponse({ status: 409, type: ApiErrorView, description: 'Conflict (e.g. duplicate code, version mismatch)' }),
    ApiResponse({ status: 422, type: ApiErrorView, description: 'Validation failed (details lists the field messages)' }),
    ApiResponse({ status: 429, type: ApiErrorView, description: 'Too many requests' }),
  );

// -------------------------------------------------------------- pagination

/** Build the { data, page, pageSize, total } envelope schema for a list endpoint. */
export function PageDto<Item>(ItemClass: Type<Item>, name: string): Type<{
  data: Item[];
  page: number;
  pageSize: number;
  total: number;
}> {
  class PageView {
    @ApiProperty({ type: [ItemClass] }) data: Item[];
    @ApiProperty({ example: 1 }) page: number;
    @ApiProperty({ example: 20 }) pageSize: number;
    @ApiProperty({ example: 0 }) total: number;
  }
  Object.defineProperty(PageView, 'name', { value: name });
  return PageView as Type<{ data: Item[]; page: number; pageSize: number; total: number }>;
}

// ----------------------------------------------------------------- address

export class AddressView {
  @ApiPropertyOptional() line1?: string;
  @ApiPropertyOptional() line2?: string;
  @ApiPropertyOptional() city?: string;
  @ApiPropertyOptional() province?: string;
  @ApiPropertyOptional() postalCode?: string;
  @ApiPropertyOptional({ description: 'ISO 3166-1 alpha-2' }) country?: string;
  @ApiPropertyOptional() phone?: string;
}

// ------------------------------------------------------------------ catalog

export class MediaAssetView {
  @ApiProperty() id: string;
  @ApiProperty() filename: string;
  @ApiProperty() mimeType: string;
  @ApiProperty() sizeBytes: number;
  @ApiProperty() checksum: string;
  @ApiProperty(SN) alt: string | null;
  @ApiProperty({ example: '/v1/media/01J.../file' }) url: string;
  @ApiProperty(DTN) archivedAt: string | null;
  @ApiProperty(DT) createdAt: string;
}

export class CategoryView {
  @ApiProperty() id: string;
  @ApiProperty(SN) parentId: string | null;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty() path: string;
  @ApiProperty() depth: number;
  @ApiProperty() position: number;
  @ApiProperty(DTN) archivedAt: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class CategoryListItemView extends CategoryView {
  @ApiProperty() productCount: number;
}

export class AttributeOptionView {
  @ApiProperty() code: string;
  @ApiProperty() label: string;
}

export class AttributeRulesView {
  @ApiPropertyOptional() maxLength?: number;
  @ApiPropertyOptional() pattern?: string;
  @ApiPropertyOptional() min?: number;
  @ApiPropertyOptional() max?: number;
  @ApiPropertyOptional() integer?: boolean;
  @ApiPropertyOptional({ type: [String] }) units?: string[];
}

export class AttributeView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty() type: string;
  @ApiProperty(SN) unit: string | null;
  @ApiProperty({ type: [AttributeOptionView] }) options: AttributeOptionView[];
  @ApiProperty({ type: AttributeRulesView }) rules: AttributeRulesView;
  @ApiProperty(SN) description: string | null;
  @ApiProperty(DTN) archivedAt: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class ProductSummaryView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty(SN) brand: string | null;
  @ApiProperty(SN) categoryId: string | null;
  @ApiProperty() status: string;
  @ApiProperty() lockVersion: number;
  @ApiProperty() completeness: number;
  @ApiProperty() hasUnpublishedChanges: boolean;
  @ApiProperty({ type: 'integer', nullable: true }) publishedVersion: number | null;
  @ApiProperty(DTN) publishedAt: string | null;
  @ApiProperty(DTN) archivedAt: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class ListPriceView {
  @ApiProperty() variantId: string;
  @ApiProperty() sku: string;
  @ApiProperty() currency: string;
  @ApiProperty(SN) amount: string | null;
  @ApiProperty(SN) compareAtAmount: string | null;
}

export class ProductListItemView extends ProductSummaryView {
  @ApiProperty() skuCount: number;
  @ApiProperty({ type: [String], description: 'Library tags (v3.2)' }) tags: string[];
  @ApiPropertyOptional({ type: 'array', items: { type: 'object', additionalProperties: true }, description: 'With withReadiness: per connection {connectionId, status, issues}' })
  readiness?: unknown[];
  @ApiPropertyOptional({ type: [ListPriceView], description: 'With withPrices: active variants and their price in priceCurrency (v3.1)' })
  prices?: ListPriceView[];
}

export class CategoryRefView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
}

export class ProductOptionView {
  @ApiProperty() name: string;
  @ApiProperty({ type: [String] }) values: string[];
}

export class VariantView {
  @ApiProperty() id: string;
  @ApiProperty() productId: string;
  @ApiProperty() sku: string;
  @ApiProperty(SN) title: string | null;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } }) optionValues: Record<string, string>;
  @ApiProperty(SN) barcode: string | null;
  @ApiProperty({ type: 'integer', nullable: true }) weightGrams: number | null;
  @ApiProperty() status: string;
  @ApiProperty() position: number;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class VariantPriceView {
  @ApiProperty() currency: string;
  @ApiProperty() amount: string;
  @ApiProperty(SN) compareAtAmount: string | null;
}

export class PriceView extends VariantPriceView {
  @ApiProperty(DT) updatedAt: string;
}

export class SkuPriceView extends PriceView {
  @ApiProperty() sku: string;
  @ApiProperty() variantId: string;
  @ApiProperty() productId: string;
}

export class StockTotalsView {
  @ApiProperty() available: number;
  @ApiProperty() onHand: number;
  @ApiProperty() committed: number;
  @ApiProperty() incoming: number;
  @ApiProperty() unavailable: number;
}

export class VariantDetailView extends VariantView {
  @ApiProperty({ type: [VariantPriceView] }) prices: VariantPriceView[];
  @ApiProperty({ type: StockTotalsView, nullable: true }) inventory: StockTotalsView | null;
}

export class ProductMediaEntryView {
  @ApiProperty() assetId: string;
  @ApiProperty(SN) variantId: string | null;
  @ApiProperty() position: number;
  @ApiProperty() isPrimary: boolean;
  @ApiProperty() filename: string;
  @ApiProperty() mimeType: string;
  @ApiProperty(SN) alt: string | null;
  @ApiProperty() url: string;
}

export class ProductAttributeValueView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty() type: string;
  @ApiProperty(SN) unit: string | null;
  @ApiProperty({ type: [AttributeOptionView] }) options: AttributeOptionView[];
  @ApiProperty({ type: AttributeRulesView }) rules: AttributeRulesView;
  @ApiProperty() required: boolean;
  @ApiProperty() weight: number;
  @ApiProperty(SN) inheritedFrom: string | null;
  @ApiProperty({ description: 'The stored value; shape depends on the attribute type. Null when not filled.' })
  value: unknown;
}

export class ProductTranslationView {
  @ApiProperty(SN) name: string | null;
  @ApiProperty(SN) description: string | null;
  @ApiProperty(SN) seoTitle: string | null;
  @ApiProperty(SN) seoDescription: string | null;
}

export class ProductDetailView extends ProductSummaryView {
  @ApiProperty({ type: CategoryRefView, nullable: true }) category: CategoryRefView | null;
  @ApiProperty(SN) description: string | null;
  @ApiProperty(SN) seoTitle: string | null;
  @ApiProperty(SN) seoDescription: string | null;
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'object', properties: { name: SN, description: SN, seoTitle: SN, seoDescription: SN } },
    description: 'locale -> translated content (v3.1); a null field falls back to the main content',
  })
  translations: Record<string, ProductTranslationView>;
  @ApiProperty({ type: [String], description: 'Library tags (v3.2)' }) tags: string[];
  @ApiProperty({ type: [ProductOptionView] }) options: ProductOptionView[];
  @ApiProperty({ type: [ProductAttributeValueView] }) attributes: ProductAttributeValueView[];
  @ApiProperty({ type: 'object', additionalProperties: true, description: 'Values of attributes outside the category template, by code' })
  extraAttributes: Record<string, unknown>;
  @ApiProperty({ type: [VariantDetailView] }) variants: VariantDetailView[];
  @ApiProperty({ type: [ProductMediaEntryView] }) media: ProductMediaEntryView[];
  @ApiProperty({ type: [String], description: 'Completeness gaps (attribute codes and markers like description, variant, image)' })
  missing: string[];
}

// ---------------------------------------------------------------- inventory

export class LocationView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty({ type: AddressView, nullable: true }) address: AddressView | null;
  @ApiProperty() priority: number;
  @ApiProperty(DTN) archivedAt: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class InventoryLevelView extends StockTotalsView {
  @ApiProperty() inventoryItemId: string;
  @ApiProperty() locationId: string;
  @ApiProperty() sku: string;
  @ApiProperty(SN) variantTitle: string | null;
  @ApiProperty() productId: string;
  @ApiProperty() productName: string;
  @ApiProperty() locationCode: string;
  @ApiProperty() locationName: string;
  @ApiProperty(DT) updatedAt: string;
}

export class MovementReferenceView {
  @ApiProperty() type: string;
  @ApiProperty() id: string;
}

export class MovementActorView {
  @ApiProperty({ enum: ['user', 'token', 'system'] }) type: string;
  @ApiProperty(SN) id: string | null;
  @ApiProperty() name: string;
}

export class MovementChangeView {
  @ApiProperty() sku: string;
  @ApiProperty() inventoryItemId: string;
  @ApiProperty() locationId: string;
  @ApiProperty() state: string;
  @ApiProperty() delta: number;
  @ApiProperty() quantityAfter: number;
}

export class MovementView {
  @ApiProperty() id: string;
  @ApiProperty() action: string;
  @ApiProperty(SN) reason: string | null;
  @ApiProperty({ type: MovementReferenceView, nullable: true }) reference: MovementReferenceView | null;
  @ApiProperty(SN) note: string | null;
  @ApiProperty({ type: MovementActorView }) actor: MovementActorView;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty({ type: [MovementChangeView] }) changes: MovementChangeView[];
}

// ------------------------------------------------------------------- orders

export class OrderConnectionRefView {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty() platform: string;
}

export class OrderView {
  @ApiProperty() id: string;
  @ApiProperty() connectionId: string;
  @ApiProperty(SN) customerId: string | null;
  @ApiPropertyOptional({ type: OrderConnectionRefView }) connection?: OrderConnectionRefView;
  @ApiProperty() name: string;
  @ApiProperty() currency: string;
  @ApiProperty() financialStatus: string;
  @ApiProperty() fulfillmentStatus: string;
  @ApiProperty(DTN) cancelledAt: string | null;
  @ApiProperty(SN) subtotalPrice: string | null;
  @ApiProperty(SN) totalDiscounts: string | null;
  @ApiProperty(SN) totalTax: string | null;
  @ApiProperty(SN) totalPrice: string | null;
  @ApiProperty(SN) email: string | null;
  @ApiProperty(SN) phone: string | null;
  @ApiProperty(SN) customerName: string | null;
  @ApiProperty({ type: AddressView, nullable: true }) shippingAddress: AddressView | null;
  @ApiProperty({ type: AddressView, nullable: true }) billingAddress: AddressView | null;
  @ApiProperty(SN) locationId: string | null;
  @ApiProperty() hasUnmatchedLines: boolean;
  @ApiProperty(SN) inventoryError: string | null;
  @ApiProperty({ ...SN, description: "The buyer's order note" }) note: string | null;
  @ApiProperty({ enum: ['auto_approved', 'held', 'approved', 'rejected', 'not_required'], description: 'Review gate (v2.1): only auto_approved, approved and not_required orders can ship' })
  reviewStatus: string;
  @ApiProperty({ type: () => [ReviewReasonView] }) reviewReasons: ReviewReasonView[];
  @ApiProperty(DTN) reviewedAt: string | null;
  @ApiProperty(SN) reviewedBy: string | null;
  @ApiProperty(DT) placedAt: string;
  @ApiProperty(DTN) channelUpdatedAt: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class OrderLineItemView {
  @ApiProperty() id: string;
  @ApiProperty(SN) variantId: string | null;
  @ApiProperty(SN) sku: string | null;
  @ApiProperty() title: string;
  @ApiProperty() quantity: number;
  @ApiProperty() currentQuantity: number;
  @ApiProperty() fulfilledQuantity: number;
  @ApiProperty(SN) price: string | null;
  @ApiProperty(SN) totalDiscount: string | null;
  @ApiProperty() committedQuantity: number;
  @ApiProperty() shippedQuantity: number;
}

export class FulfillmentLineView {
  @ApiProperty() lineItemId: string;
  @ApiProperty() quantity: number;
}

export class FulfillmentView {
  @ApiProperty() id: string;
  @ApiProperty(SN) externalId: string | null;
  @ApiProperty() origin: string;
  @ApiProperty() status: string;
  @ApiProperty({ type: [FulfillmentLineView] }) lineItems: FulfillmentLineView[];
  @ApiProperty(SN) trackingCompany: string | null;
  @ApiProperty(SN) trackingNumber: string | null;
  @ApiProperty(SN) trackingUrl: string | null;
  @ApiProperty() notifyCustomer: boolean;
  @ApiProperty(SN) jobId: string | null;
  @ApiProperty(SN) error: string | null;
  @ApiProperty(SN) createdBy: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class OrderCustomerRefView {
  @ApiProperty() id: string;
  @ApiProperty(SN) displayName: string | null;
  @ApiPropertyOptional(SN) email?: string | null;
  @ApiPropertyOptional(SN) phone?: string | null;
}

export class OrderMovementRefView {
  @ApiProperty() id: string;
  @ApiProperty() action: string;
  @ApiProperty(SN) note: string | null;
  @ApiProperty(DT) createdAt: string;
}

export class OrderEventView {
  @ApiProperty() id: number;
  @ApiProperty({ example: 'review.held' }) kind: string;
  @ApiProperty() message: string;
  @ApiPropertyOptional() data?: unknown;
  @ApiProperty(SN) actor: string | null;
  @ApiProperty(DT) createdAt: string;
}

export class OrderDetailView extends OrderView {
  @ApiProperty({ type: [OrderEventView], description: 'Order timeline (review decisions with reasons)' }) timeline: OrderEventView[];
  @ApiPropertyOptional({ description: 'Whether the console may offer fulfilment for this order (detail reads only)' })
  canFulfill?: boolean;
  @ApiProperty(SN) externalId: string | null;
  @ApiProperty({ type: OrderCustomerRefView, nullable: true }) customer: OrderCustomerRefView | null;
  @ApiProperty({ type: [FulfillmentView] }) fulfillments: FulfillmentView[];
  @ApiProperty({ type: [OrderLineItemView] }) lineItems: OrderLineItemView[];
  @ApiProperty({ type: [OrderMovementRefView] }) movements: OrderMovementRefView[];
}

export class CustomerView {
  @ApiProperty() id: string;
  @ApiProperty() displayName: string;
  @ApiProperty(SN) firstName: string | null;
  @ApiProperty(SN) lastName: string | null;
  @ApiProperty(SN) email: string | null;
  @ApiProperty(SN) phone: string | null;
  @ApiProperty({ type: [String] }) tags: string[];
  @ApiProperty({ type: 'boolean', nullable: true }) acceptsMarketing: boolean | null;
  @ApiProperty({ type: [AddressView] }) addresses: AddressView[];
  @ApiProperty({ type: AddressView, nullable: true }) defaultAddress: AddressView | null;
  @ApiProperty(SN) note: string | null;
  @ApiPropertyOptional() ordersCount?: number;
  @ApiProperty(DTN) lastOrderAt: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

// --------------------------------------------------------------------- jobs

export class JobCreatedByView {
  @ApiProperty({ enum: ['user', 'token', 'system'] }) type: string;
  @ApiProperty(SN) id: string | null;
  @ApiProperty(SN) name: string | null;
}

export class JobProgressView {
  @ApiProperty() done: number;
  @ApiProperty({ type: 'integer', nullable: true }) total: number | null;
}

export class JobView {
  @ApiProperty() id: string;
  @ApiProperty({ example: 'export.products' }) type: string;
  @ApiProperty({ enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] }) status: string;
  @ApiProperty({ type: 'object', additionalProperties: true }) payload: Record<string, unknown>;
  @ApiProperty({ description: 'Job-type specific result; null until finished' }) result: unknown;
  @ApiProperty(SN) error: string | null;
  @ApiProperty({ type: JobProgressView }) progress: JobProgressView;
  @ApiProperty() attempts: number;
  @ApiProperty() maxAttempts: number;
  @ApiProperty(DT) runAfter: string;
  @ApiProperty() cancelRequested: boolean;
  @ApiProperty(SN) connectionId: string | null;
  @ApiProperty() hasFile: boolean;
  @ApiProperty({ type: JobCreatedByView }) createdBy: JobCreatedByView;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DTN) startedAt: string | null;
  @ApiProperty(DTN) finishedAt: string | null;
}

export class JobLogView {
  @ApiProperty() id: number;
  @ApiProperty({ enum: ['info', 'warn', 'error'] }) level: string;
  @ApiProperty() message: string;
  @ApiProperty(DT) createdAt: string;
}

// ------------------------------------------------------- users, roles, tokens

export class UserRoleRefView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
}

export class UserView {
  @ApiProperty() id: string;
  @ApiProperty() username: string;
  @ApiProperty() displayName: string;
  @ApiProperty(SN) email: string | null;
  @ApiProperty() isActive: boolean;
  @ApiProperty() mustChangePassword: boolean;
  @ApiProperty() twoFactorEnabled: boolean;
  @ApiProperty(DTN) lastLoginAt: string | null;
  @ApiProperty({ type: [UserRoleRefView] }) roles: UserRoleRefView[];
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class RoleView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty(SN) description: string | null;
  @ApiProperty() isSystem: boolean;
  @ApiProperty({ type: [String] }) permissions: string[];
  @ApiPropertyOptional() userCount?: number;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class PermissionEntryView {
  @ApiProperty({ example: 'catalog.read' }) code: string;
  @ApiProperty() description: string;
}

export class TokenCreatorView {
  @ApiProperty() id: string;
  @ApiProperty() username: string;
}

export class TokenView {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty({ example: 'chk_Ab3dEf...' }) prefix: string;
  @ApiProperty({ type: [String] }) permissions: string[];
  @ApiProperty({ type: TokenCreatorView }) createdBy: TokenCreatorView;
  @ApiProperty(DTN) expiresAt: string | null;
  @ApiProperty(DTN) revokedAt: string | null;
  @ApiProperty(DTN) lastUsedAt: string | null;
  @ApiProperty(SN) lastUsedIp: string | null;
  @ApiProperty(DT) createdAt: string;
}

export class CreatedTokenView extends TokenView {
  @ApiProperty({ description: 'The full token; shown once and never stored' }) token: string;
}

// ------------------------------------------------------- settings and stats

export class SettingsView {
  @ApiProperty({ example: 'Asia/Shanghai' }) timezone: string;
  @ApiProperty({ example: 'USD' }) defaultCurrency: string;
  @ApiProperty({ example: 80 }) completenessThreshold: number;
  @ApiProperty({ enum: ['off', 'optional', 'required'], description: 'Global two-factor sign-in policy' })
  twoFactor: string;
  @ApiProperty({ example: 'en', description: 'Language of the main product content (BCP 47)' }) defaultLocale: string;
  @ApiProperty({ type: [String], example: ['fr', 'de'], description: 'Languages products are translated into' }) contentLocales: string[];
}

/** What callers without settings.manage may see: display settings only, no security policy. */
export class PublicSettingsView {
  @ApiProperty({ example: 'Asia/Shanghai' }) timezone: string;
  @ApiProperty({ example: 'USD' }) defaultCurrency: string;
  @ApiProperty({ example: 80 }) completenessThreshold: number;
  @ApiProperty({ example: 'en', description: 'Language of the main product content (BCP 47)' }) defaultLocale: string;
  @ApiProperty({ type: [String], example: ['fr', 'de'], description: 'Languages products are translated into' }) contentLocales: string[];
}

export class StatsView {
  @ApiProperty() products: number;
  @ApiProperty() published: number;
  @ApiProperty() withUnpublishedChanges: number;
  @ApiProperty() skus: number;
  @ApiProperty() categories: number;
  @ApiProperty() averageCompleteness: number;
}

export class DashboardInventoryView {
  @ApiProperty() available: number;
  @ApiProperty() committed: number;
  @ApiProperty() incoming: number;
  @ApiProperty() outOfStockSkus: number;
}

export class DashboardDayView {
  @ApiProperty({ example: '2026-01-05' }) date: string;
  @ApiProperty() orders: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' }, description: 'Revenue per currency, decimal strings' })
  revenue: Record<string, string>;
}

export class DashboardRecentOrderView {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty(SN) customerName: string | null;
  @ApiProperty(SN) totalPrice: string | null;
  @ApiProperty() currency: string;
  @ApiProperty() fulfillmentStatus: string;
  @ApiProperty() cancelled: boolean;
  @ApiProperty(DT) placedAt: string;
  @ApiProperty() store: string;
}

export class DashboardOrdersView {
  @ApiProperty() timezone: string;
  @ApiProperty({ type: [DashboardDayView] }) days: DashboardDayView[];
  @ApiProperty() toFulfill: number;
  @ApiProperty() problems: number;
  @ApiProperty({ type: [DashboardRecentOrderView] }) recent: DashboardRecentOrderView[];
}

export class DashboardCustomersView {
  @ApiProperty() total: number;
  @ApiProperty() new30d: number;
}

export class DashboardChannelView {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty() platform: string;
  @ApiProperty() status: string;
  @ApiProperty(DTN) lastOrderPullAt: string | null;
  @ApiProperty({ type: 'boolean', nullable: true }) lastTestOk: boolean | null;
  @ApiProperty() openConflicts: number;
  @ApiProperty() failedJobs7d: number;
}

export class DashboardWebhooksView {
  @ApiProperty() active: number;
  @ApiProperty() disabled: number;
  @ApiProperty() failedDeliveries7d: number;
}

export class DashboardSystemView {
  @ApiProperty({ type: [String], example: ['secret_key_placeholder'] }) warnings: string[];
}

/** Each section is present only when the caller holds the permission for that area. */
export class DashboardView {
  @ApiPropertyOptional({ type: DashboardInventoryView }) inventory?: DashboardInventoryView;
  @ApiPropertyOptional({ type: DashboardOrdersView }) orders?: DashboardOrdersView;
  @ApiPropertyOptional({ type: DashboardCustomersView }) customers?: DashboardCustomersView;
  @ApiPropertyOptional({ type: [DashboardChannelView] }) channels?: DashboardChannelView[];
  @ApiPropertyOptional({ type: DashboardWebhooksView }) webhooks?: DashboardWebhooksView;
  @ApiPropertyOptional({ type: DashboardSystemView }) system?: DashboardSystemView;
}

// --------------------------------------------------------------------- auth

/** POST /auth/login and /auth/login/second-factor: either a session was set (expiresAt) or a second factor is due. */
export class LoginResponseView {
  @ApiPropertyOptional(DT) expiresAt?: string;
  @ApiPropertyOptional() mustChangePassword?: boolean;
  @ApiPropertyOptional() twoFactorRequired?: boolean;
  @ApiPropertyOptional() challenge?: string;
  @ApiPropertyOptional(DT) challengeExpiresAt?: string;
}

export class MeTwoFactorView {
  @ApiProperty({ enum: ['off', 'optional', 'required'] }) policy: string;
  @ApiProperty() enabled: boolean;
  @ApiProperty() setupRequired: boolean;
}

export class MeView {
  @ApiProperty({ enum: ['user', 'token', 'system'] }) kind: string;
  @ApiProperty() id: string;
  @ApiPropertyOptional() name?: string;
  @ApiPropertyOptional() username?: string;
  @ApiPropertyOptional() displayName?: string;
  @ApiPropertyOptional(SN) email?: string | null;
  @ApiPropertyOptional() mustChangePassword?: boolean;
  @ApiPropertyOptional({ type: MeTwoFactorView }) twoFactor?: MeTwoFactorView;
  @ApiProperty({ type: [String] }) permissions: string[];
}

// ----------------------------------------------------------------- channels

export class SyncSettingsView {
  @ApiProperty() autoPushProducts: boolean;
  @ApiProperty() autoPushInventory: boolean;
  @ApiProperty() pullOrders: boolean;
  @ApiProperty() orderPullMinutes: number;
  @ApiProperty(SN) currency: string | null;
  @ApiProperty({ enum: ['active', 'draft'] }) productStatus: string;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } }) locationMap: Record<string, string>;
  @ApiProperty(SN) orderLocationId: string | null;
  @ApiProperty() pushImages: boolean;
}

export class ConnectionTestView {
  @ApiProperty(DT) at: string;
  @ApiProperty() ok: boolean;
  @ApiProperty(SN) message: string | null;
}

export class ConnectionUserView {
  @ApiProperty() id: string;
  @ApiProperty() username: string;
  @ApiProperty() displayName: string;
}

export class ConnectionView {
  @ApiProperty() id: string;
  @ApiProperty() platform: string;
  @ApiProperty() platformName: string;
  @ApiProperty() name: string;
  @ApiProperty() status: string;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } }) settings: Record<string, string>;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' }, description: 'Masked credential hints (last characters only)' })
  credentials: Record<string, string>;
  @ApiProperty() hasCredentials: boolean;
  @ApiProperty({ type: ConnectionTestView, nullable: true }) lastTest: ConnectionTestView | null;
  @ApiProperty({ type: [ConnectionUserView] }) users: ConnectionUserView[];
  @ApiProperty({ type: [String] }) capabilities: string[];
  @ApiProperty({ type: SyncSettingsView }) syncSettings: SyncSettingsView;
  @ApiProperty(DTN) lastOrderPullAt: string | null;
  @ApiProperty(DTN) archivedAt: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class AttributeDefView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty() type: string;
  @ApiProperty(SN) unit: string | null;
  @ApiProperty({ type: [AttributeOptionView] }) options: AttributeOptionView[];
  @ApiProperty({ type: AttributeRulesView }) rules: AttributeRulesView;
}

export class TemplateEntryView {
  @ApiProperty({ type: AttributeDefView }) attribute: AttributeDefView;
  @ApiProperty() required: boolean;
  @ApiProperty() weight: number;
  @ApiProperty() position: number;
  @ApiProperty(SN) inheritedFrom: string | null;
}

export class TemplateBindingView {
  @ApiProperty() attributeId: string;
  @ApiProperty() required: boolean;
  @ApiProperty() weight: number;
  @ApiProperty() position: number;
}

export class PublishedByView {
  @ApiProperty() id: string;
  @ApiProperty(SN) username: string | null;
}

export class VersionMetaView {
  @ApiProperty() versionNo: number;
  @ApiProperty(DT) publishedAt: string;
  @ApiProperty({ type: PublishedByView, nullable: true }) publishedBy: PublishedByView | null;
}

export class SnapshotVariantView {
  @ApiProperty() id: string;
  @ApiProperty() sku: string;
  @ApiProperty(SN) title: string | null;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } }) optionValues: Record<string, string>;
  @ApiProperty(SN) barcode: string | null;
  @ApiProperty({ type: 'integer', nullable: true }) weightGrams: number | null;
  @ApiProperty() position: number;
}

/** The published snapshot: what channels and external systems consume. */
export class PublishedSnapshotView {
  @ApiProperty() id: string;
  @ApiProperty() versionNo: number;
  @ApiProperty(DT) publishedAt: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty(SN) brand: string | null;
  @ApiProperty({ type: CategoryRefView, nullable: true }) category: CategoryRefView | null;
  @ApiProperty(SN) description: string | null;
  @ApiPropertyOptional(SN) seoTitle?: string | null;
  @ApiPropertyOptional(SN) seoDescription?: string | null;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'locale -> translated content (v3.1; absent in versions published before)' })
  translations?: Record<string, unknown>;
  @ApiProperty({ type: [ProductOptionView] }) options: ProductOptionView[];
  @ApiProperty({ type: 'object', additionalProperties: true, description: 'Filled attribute values by code' })
  attributes: Record<string, unknown>;
  @ApiProperty({ type: [SnapshotVariantView] }) variants: SnapshotVariantView[];
  @ApiProperty({ type: [ProductMediaEntryView] }) media: ProductMediaEntryView[];
}

export class BatchItemResultView {
  @ApiProperty() id: string;
  @ApiProperty() ok: boolean;
  @ApiPropertyOptional({ type: ApiErrorBodyView }) error?: ApiErrorBodyView;
}

export class BatchUpdateResultView {
  @ApiProperty() updated: number;
  @ApiProperty() failed: number;
  @ApiProperty({ type: [BatchItemResultView] }) results: BatchItemResultView[];
}

export class LocationRefView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty() priority: number;
}

export class SkuLocationStockView extends StockTotalsView {
  @ApiProperty({ type: LocationRefView }) location: LocationRefView;
}

export class SkuStockView {
  @ApiProperty() inventoryItemId: string;
  @ApiProperty() sku: string;
  @ApiProperty() variantId: string;
  @ApiProperty() productId: string;
  @ApiProperty() tracked: boolean;
  @ApiProperty(SN) unitCost: string | null;
  @ApiProperty(SN) costCurrency: string | null;
  @ApiProperty({ type: StockTotalsView }) totals: StockTotalsView;
  @ApiProperty({ type: [SkuLocationStockView] }) locations: SkuLocationStockView[];
}

export class VerifyResultView {
  @ApiProperty() ok: boolean;
  @ApiProperty() checkedLevels: number;
  @ApiProperty({ type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Level rows that disagree with the ledger' })
  mismatches: unknown[];
}

/** POST /channels/connections/:id/test — the adapter result plus the timestamp. Adapters may add platform-specific fields. */
export class BatchPricesResultView {
  @ApiProperty() updated: number;
}

export class ConnectionTestResultView {
  @ApiProperty() ok: boolean;
  @ApiPropertyOptional(SN) message?: string | null;
  @ApiProperty(DT) testedAt: string;
}

export class MappingView {
  @ApiProperty() id: string;
  @ApiProperty() connectionId: string;
  @ApiProperty() objectType: string;
  @ApiProperty() internalId: string;
  @ApiProperty() externalId: string;
  @ApiProperty(SN) externalVersion: string | null;
  @ApiProperty(DTN) lastSyncedAt: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

// -------------------------------------------------------------- collections

export class CollectionRuleView {
  @ApiProperty({ example: 'brand' }) field: string;
  @ApiProperty({ example: 'equals' }) operator: string;
  @ApiProperty({ example: 'Hound' }) value: string;
}

export class CollectionView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() title: string;
  @ApiProperty(SN) description: string | null;
  @ApiProperty(SN) imageMediaId: string | null;
  @ApiProperty({ enum: ['manual', 'rule'] }) membershipMode: string;
  @ApiProperty({ type: 'string', enum: ['all', 'any'], nullable: true }) matchMode: string | null;
  @ApiProperty({ enum: ['manual', 'alpha_asc', 'alpha_desc', 'price_asc', 'price_desc', 'created_desc'] }) sortMode: string;
  @ApiProperty({ enum: ['active', 'archived'] }) status: string;
  @ApiProperty() lockVersion: number;
  @ApiProperty(DTN) archivedAt: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class CollectionDetailView extends CollectionView {
  @ApiProperty({ type: [CollectionRuleView] }) rules: CollectionRuleView[];
  @ApiProperty({ description: 'Active member products now (manual list or rule result)' }) memberCount: number;
}

export class CollectionChannelSummaryView {
  @ApiProperty() connectionId: string;
  @ApiProperty() connectionName: string;
  @ApiProperty() platform: string;
  @ApiProperty({ enum: ['rules', 'materialized', 'none'] }) syncMode: string;
  @ApiProperty(SN) syncModeReason: string | null;
  @ApiProperty(DTN) lastSyncedAt: string | null;
  @ApiProperty(SN) lastError: string | null;
  @ApiProperty() openConflicts: number;
}

export class CollectionListItemView extends CollectionView {
  @ApiProperty() memberCount: number;
  @ApiProperty({ type: [CollectionChannelSummaryView], description: 'Connections the collection is synced to' })
  channels: CollectionChannelSummaryView[];
}

export class CollectionMemberView {
  @ApiProperty() productId: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty(SN) brand: string | null;
  @ApiProperty() status: string;
  @ApiProperty(SN) categoryId: string | null;
  @ApiProperty({ type: 'integer', nullable: true, description: 'Manual collections only' }) position: number | null;
}

export class CollectionMemberCountView {
  @ApiProperty() memberCount: number;
}

export class CollectionChannelView {
  @ApiProperty() connectionId: string;
  @ApiProperty() connectionName: string;
  @ApiProperty() platform: string;
  @ApiProperty({ description: 'The platform supports collections' }) supported: boolean;
  @ApiProperty({ description: 'Synced to this connection (created here or taken over)' }) enrolled: boolean;
  @ApiProperty({ type: 'string', enum: ['library', 'channel'], nullable: true }) origin: string | null;
  @ApiProperty({ enum: ['rules', 'materialized', 'none'], description: 'rules: the platform evaluates our rules; materialized: we send the member list; none: not synced (see the reason)' })
  syncMode: string;
  @ApiProperty(SN) syncModeReason: string | null;
  @ApiProperty(SN) externalId: string | null;
  @ApiProperty(DTN) lastSyncedAt: string | null;
  @ApiProperty(SN) lastError: string | null;
  @ApiProperty() openConflicts: number;
}

// ------------------------------------------------------------- order review

export class ReviewReasonView {
  @ApiProperty() ruleId: string;
  @ApiProperty({ enum: ['amount_over', 'risk_words', 'incomplete_address', 'duplicate_order', 'stock_problem', 'always_review'] }) type: string;
  @ApiProperty() message: string;
}

export class ReviewRuleView {
  @ApiProperty() id: string;
  @ApiProperty({ enum: ['amount_over', 'risk_words', 'incomplete_address', 'duplicate_order', 'stock_problem', 'always_review'] }) type: string;
  @ApiProperty() name: string;
  @ApiProperty() enabled: boolean;
  @ApiProperty({ type: 'object', additionalProperties: true }) params: Record<string, unknown>;
  @ApiProperty() position: number;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class ReviewQueueItemView {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty(DT) placedAt: string;
  @ApiProperty() totalPrice: string;
  @ApiProperty() currency: string;
  @ApiProperty(SN) customerName: string | null;
  @ApiProperty(SN) email: string | null;
  @ApiProperty({ type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } }) connection: { id: string; name: string };
  @ApiProperty() reviewStatus: string;
  @ApiProperty({ type: [ReviewReasonView] }) reviewReasons: ReviewReasonView[];
  @ApiProperty(DTN) reviewedAt: string | null;
  @ApiProperty(SN) reviewedBy: string | null;
  @ApiProperty(DTN) cancelledAt: string | null;
}

export class ReviewSummaryView {
  @ApiProperty() held: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'integer' }, description: 'Held orders per rule type' }) byType: Record<string, number>;
}

export class ReviewDecisionView {
  @ApiProperty() updated: number;
  @ApiProperty({ enum: ['approved', 'rejected'] }) reviewStatus: string;
}

// --------------------------------------------------------------- file channel

export class ImportColumnView {
  @ApiProperty() index: number;
  @ApiProperty() header: string;
  @ApiProperty({ type: 'string', nullable: true, description: 'Field key, "option", "option_name:N" / "option_value:N", "attr:<code>", or null (ignored)' })
  target: string | null;
  @ApiProperty({ description: 'Guess confidence 0-1 (1 = chosen or from a template)' }) confidence: number;
  @ApiProperty({ type: [String] }) samples: string[];
}

export class ImportSessionView {
  @ApiProperty() id: string;
  @ApiProperty({ enum: ['products', 'inventory', 'prices'] }) entity: string;
  @ApiProperty() filename: string;
  @ApiProperty({ enum: ['open', 'committed'] }) status: string;
  @ApiProperty({ type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, name: { type: 'string' }, rows: { type: 'integer' } } } })
  sheets: Array<{ index: number; name: string; rows: number }>;
  @ApiProperty() sheetIndex: number;
  @ApiProperty({ description: '0-based row holding the column names' }) headerRow: number;
  @ApiProperty({ type: 'array', items: { type: 'array', items: { type: 'string' } }, description: 'The first rows of the sheet as they are' }) head: string[][];
  @ApiProperty({ type: [ImportColumnView] }) columns: ImportColumnView[];
  @ApiProperty({ type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, required: { type: 'boolean' } } } }) fields: Array<{ key: string; required: boolean }>;
  @ApiProperty({ type: [String], description: 'Attribute codes (products: attr:<code> targets)' }) attributes: string[];
  @ApiProperty({ type: [String] }) mappingErrors: string[];
  @ApiProperty({ type: [String] }) warnings: string[];
  @ApiProperty(SN) templateId: string | null;
  @ApiProperty() dataRows: number;
  @ApiProperty({ nullable: true, type: 'object', additionalProperties: true, description: '{ jobId, dryRun, at, counts: { created, updated, skipped, error, applied } }' })
  lastCheck: unknown;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class ImportTemplateView {
  @ApiProperty() id: string;
  @ApiProperty() entity: string;
  @ApiProperty() name: string;
  @ApiProperty() headerRow: number;
  @ApiProperty({ type: 'array', items: { type: 'object', properties: { header: { type: 'string' }, target: { type: 'string', nullable: true } } } })
  columns: Array<{ header: string; target: string | null }>;
  @ApiProperty(SN) createdBy: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

// ------------------------------------------------------------------ shipping

export class GiftRuleView {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty() enabled: boolean;
  @ApiProperty({ enum: ['order_total_over', 'contains_sku'] }) trigger: string;
  @ApiProperty({ type: 'object', additionalProperties: true }) params: Record<string, unknown>;
  @ApiProperty(SN) giftSku: string | null;
  @ApiProperty() giftQuantity: number;
  @ApiProperty() position: number;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class ShipBatchLineView {
  @ApiProperty() id: string;
  @ApiProperty() orderId: string;
  @ApiProperty() orderName: string;
  @ApiProperty(SN) orderLineId: string | null;
  @ApiProperty(SN) giftId: string | null;
  @ApiProperty(SN) sku: string | null;
  @ApiProperty() title: string;
  @ApiProperty() quantity: number;
}

export class ShipBatchView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty({ enum: ['open', 'shipping', 'shipped', 'partially_shipped', 'cancelled'] }) status: string;
  @ApiProperty({ type: 'object', properties: { id: { type: 'string' }, code: { type: 'string' }, name: { type: 'string' } } }) location: { id: string; code: string; name: string };
  @ApiProperty(SN) customerId: string | null;
  @ApiProperty({ type: 'object', nullable: true, additionalProperties: true }) shipTo: unknown;
  @ApiProperty({ type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } } }) orders: Array<{ id: string; name: string }>;
  @ApiProperty({ type: [ShipBatchLineView] }) lines: ShipBatchLineView[];
  @ApiProperty(SN) trackingCompany: string | null;
  @ApiProperty(SN) trackingNumber: string | null;
  @ApiProperty(SN) trackingUrl: string | null;
  @ApiProperty(SN) error: string | null;
  @ApiProperty(SN) createdBy: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DTN) shippedAt: string | null;
}

export class WarehouseOptionView {
  @ApiProperty() locationId: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty() available: number;
  @ApiProperty() canCover: boolean;
}

export class ShippingSuggestionView {
  @ApiProperty() orderId: string;
  @ApiProperty() orderName: string;
  @ApiProperty(SN) lineId: string | null;
  @ApiProperty(SN) giftId: string | null;
  @ApiProperty(SN) sku: string | null;
  @ApiProperty() title: string;
  @ApiProperty() quantity: number;
  @ApiProperty(SN) locationId: string | null;
  @ApiProperty(SN) suggestedLocationId: string | null;
  @ApiProperty({ type: [WarehouseOptionView] }) options: WarehouseOptionView[];
}

// ---------------------------------------------------------------- purchasing

export class SupplierView {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty(SN) contactName: string | null;
  @ApiProperty(SN) email: string | null;
  @ApiProperty(SN) phone: string | null;
  @ApiProperty(SN) address: string | null;
  @ApiProperty() currency: string;
  @ApiProperty({ type: 'integer', nullable: true }) leadTimeDays: number | null;
  @ApiProperty(SN) note: string | null;
  @ApiProperty(DTN) archivedAt: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class PurchaseOrderLineView {
  @ApiProperty() id: string;
  @ApiProperty() variantId: string;
  @ApiProperty() sku: string;
  @ApiProperty() title: string;
  @ApiProperty() quantity: number;
  @ApiProperty() receivedQuantity: number;
  @ApiProperty({ description: 'Still to arrive (0 once received or cancelled)' }) openQuantity: number;
  @ApiProperty(SN) unitCost: string | null;
}

export class PurchaseReceiptView {
  @ApiProperty() id: string;
  @ApiProperty(SN) movementId: string | null;
  @ApiProperty(SN) note: string | null;
  @ApiProperty(DT) receivedAt: string;
  @ApiProperty(SN) createdBy: string | null;
  @ApiProperty({ type: 'array', items: { type: 'object', properties: { lineId: { type: 'string' }, quantity: { type: 'integer' } } } }) lines: Array<{ lineId: string; quantity: number }>;
}

export class PurchaseOrderView {
  @ApiProperty() id: string;
  @ApiProperty({ example: 'PO-261209-001' }) number: string;
  @ApiProperty({ enum: ['draft', 'ordered', 'partially_received', 'received', 'cancelled'] }) status: string;
  @ApiProperty({ type: 'object', nullable: true, properties: { id: { type: 'string' }, code: { type: 'string' }, name: { type: 'string' }, currency: { type: 'string' } } }) supplier: unknown;
  @ApiProperty({ type: 'object', nullable: true, properties: { id: { type: 'string' }, code: { type: 'string' }, name: { type: 'string' } } }) location: unknown;
  @ApiProperty() currency: string;
  @ApiProperty({ type: 'string', nullable: true, format: 'date' }) expectedAt: string | null;
  @ApiProperty(SN) note: string | null;
  @ApiProperty() lockVersion: number;
  @ApiProperty({ type: [PurchaseOrderLineView] }) lines: PurchaseOrderLineView[];
  @ApiProperty(SN) totalCost: string | null;
  @ApiProperty({ type: [PurchaseReceiptView] }) receipts: PurchaseReceiptView[];
  @ApiProperty(DTN) orderedAt: string | null;
  @ApiProperty(DTN) closedAt: string | null;
  @ApiProperty(SN) createdBy: string | null;
  @ApiProperty(DT) createdAt: string;
  @ApiProperty(DT) updatedAt: string;
}

export class PurchaseOrderListItemView {
  @ApiProperty() id: string;
  @ApiProperty() number: string;
  @ApiProperty() status: string;
  @ApiProperty({ type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } }) supplier: { id: string; name: string };
  @ApiProperty() locationCode: string;
  @ApiProperty() currency: string;
  @ApiProperty() quantity: number;
  @ApiProperty() receivedQuantity: number;
  @ApiProperty({ type: 'string', nullable: true, format: 'date' }) expectedAt: string | null;
  @ApiProperty(DTN) orderedAt: string | null;
  @ApiProperty(DT) createdAt: string;
}
