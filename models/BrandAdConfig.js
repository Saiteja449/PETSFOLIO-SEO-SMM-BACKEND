import mongoose from "mongoose";

const campaignMetricSchema = new mongoose.Schema(
  {
    campaignId: { type: String, default: "" },
    name: { type: String, default: "" },
    status: { type: String, default: "" },
    spend: { type: Number, default: 0 },
    impressions: { type: Number, default: 0 },
    clicks: { type: Number, default: 0 },
    ctr: { type: Number, default: 0 },
    cpc: { type: Number, default: 0 },
    conversions: { type: Number, default: 0 },
    roas: { type: Number, default: 0 },
  },
  { _id: false },
);

const snapshotSchema = new mongoose.Schema(
  {
    startDate: { type: String, default: "" },
    endDate: { type: String, default: "" },
    spend: { type: Number, default: 0 },
    impressions: { type: Number, default: 0 },
    clicks: { type: Number, default: 0 },
    reach: { type: Number, default: 0 },
    ctr: { type: Number, default: 0 },
    cpc: { type: Number, default: 0 },
    conversions: { type: Number, default: 0 },
    costPerConversion: { type: Number, default: 0 },
    roas: { type: Number, default: 0 },
    campaigns: { type: [campaignMetricSchema], default: [] },
    syncedAt: { type: Date, default: null },
  },
  { _id: false },
);

const brandAdConfigSchema = new mongoose.Schema(
  {
    companyId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    metaAds: {
      enabled: { type: Boolean, default: false },
      adAccountId: { type: String, default: "", trim: true },
      businessId: { type: String, default: "", trim: true },
      pixelId: { type: String, default: "", trim: true },
      pageId: { type: String, default: "", trim: true },
      instagramBusinessAccountId: { type: String, default: "", trim: true },
      accessToken: { type: String, default: "", trim: true },
      currency: { type: String, default: "INR", trim: true },
      lastSyncedAt: { type: Date, default: null },
      lastSyncStatus: {
        type: String,
        enum: ["idle", "success", "error"],
        default: "idle",
      },
      lastSyncError: { type: String, default: "" },
    },
    googleAds: {
      enabled: { type: Boolean, default: false },
      customerId: { type: String, default: "", trim: true },
      managerAccountId: { type: String, default: "", trim: true },
      developerToken: { type: String, default: "", trim: true },
      refreshToken: { type: String, default: "", trim: true },
      conversionActionId: { type: String, default: "", trim: true },
      currency: { type: String, default: "INR", trim: true },
      lastSyncedAt: { type: Date, default: null },
      lastSyncStatus: {
        type: String,
        enum: ["idle", "success", "error"],
        default: "idle",
      },
      lastSyncError: { type: String, default: "" },
    },
    metaAdsSnapshot: {
      type: snapshotSchema,
      default: () => ({}),
    },
    googleAdsSnapshot: {
      type: snapshotSchema,
      default: () => ({}),
    },
  },
  { timestamps: true },
);

const BrandAdConfig = mongoose.model("BrandAdConfig", brandAdConfigSchema);

export default BrandAdConfig;
