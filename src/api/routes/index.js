import { Router } from "express";
import authRoutes from "../../auth/auth.routes.js";
import activityRoutes from "./activity.routes.js";
import healthRoutes from "../../observability/health.routes.js";
import aiRoutes from "./ai.routes.js";
import conversationRoutes from "./conversation.routes.js";
import locationRoutes from "./location.routes.js";
import projectRoutes from "./project.routes.js";
import researchRoutes from "./research.routes.js";
import lifeRoutes from "./life.routes.js";
import voiceRoutes from "./voice.routes.js";

const router = Router();

router.use("/health", healthRoutes);
router.use("/auth", authRoutes);
router.use("/ai", aiRoutes);
router.use("/activities", activityRoutes);
router.use("/conversations", conversationRoutes);
router.use("/location", locationRoutes);
router.use("/projects", projectRoutes);
router.use("/research", researchRoutes);
router.use("/life", lifeRoutes);
router.use("/voice", voiceRoutes);

export default router;
