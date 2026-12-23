import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import {
  listBrandAdConfigs,
  getBrandAdConfig,
  saveBrandAdConfig,
  syncBrandAds,
  getBrandAdMetrics,
} from "../controllers/brandAdsController.js";

const router = express.Router();

router.use(protect);

router.get("/", listBrandAdConfigs);
router.get("/:companyId", getBrandAdConfig);
router.put("/:companyId", saveBrandAdConfig);
router.post("/:companyId/sync", syncBrandAds);
router.get("/:companyId/metrics", getBrandAdMetrics);

export default router;
