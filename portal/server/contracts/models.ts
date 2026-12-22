/** Model choices, presets and favorites, judges, and Drive comment watches shared with Rune. */
import { z } from "zod";

const text = z.string();
const flag = z.boolean();
const time = z.number();

/** A change to a model choice: a preset, a route, its tuning, or a reset to the default. */
export const ModelSelection = z.object({
  presetId: text.optional(), provider: text.optional(), model: text.optional(), effort: text.optional(), speed: text.optional(),
  reset: flag.optional(), confirm: text.optional(),
}).meta({ rustDefault: true });
export const CatalogModel = z.object({ id: text, name: text, contextWindow: z.number(), efforts: text.array(), speeds: text.array() });
export const ModelProvider = z.object({ provider: text, label: text, icon: text.optional(), models: text.array(), catalog: CatalogModel.array() })
  .meta({ rustDefault: true });
export const CacheRate = z.object({ provider: text, rate: z.number() });
export const ModelOptionsQuery = z.object({ provider: text.optional(), model: text.optional() });
export const ModelOptions = z.object({ efforts: text.array(), speeds: text.array(), contextWindow: z.number() });
export const DefaultModel = z.object({
  provider: text, model: text, presetId: text.optional(), effort: text.optional(), speed: text, efforts: text.array(), speeds: text.array(),
  contextWindow: z.number(), cacheRates6h: CacheRate.array(), providers: ModelProvider.array(),
});
export const SessionModel = z.object({
  provider: text, model: text, presetId: text.optional(), effort: text.optional(), speed: text, overridden: flag,
  efforts: text.array(), speeds: text.array(), contextWindow: z.number(), cacheRates6h: CacheRate.array(),
});

export const ModelConfirmation = z.object({ confirmation: text, message: text });
export const SessionModelResult = z.union([ModelConfirmation, SessionModel]);

/** A favorite route; effort and speed are saved together or not at all. */
export const ModelRoute = z.object({ provider: text, model: text, effort: text.optional(), speed: text.optional() });
export const ModelPresetPick = z.object({ provider: text, model: text, effort: text, speed: text }).meta({ rustDefault: true });
export const ModelPreset = z.object({ id: text, name: text, icon: text, instructions: text.optional(), pick: ModelPresetPick })
  .meta({ rustDefault: true });
export const SaveModelPreset = z.object({ id: text, name: text, icon: text.optional(), instructions: text.optional(), pick: ModelRoute });
export const ModelPicks = z.object({ presets: ModelPreset.array(), favorites: ModelRoute.array() }).meta({ rustDefault: true });

export const SlackNames = z.object({ names: text.array() });
export const SlackJudgeUpdate = z.union([SlackNames, ModelSelection]);
export const SlackJudge = z.object({ presetId: text.optional(), names: text.array(), provider: text, model: text, providers: ModelProvider.array() });
export const CommentJudge = z.object({ presetId: text.optional(), provider: text, model: text, providers: ModelProvider.array() });

export const CommentWatch = z.object({
  id: text, name: text, mime_type: text, home: text, added_at: time, checked_at: time.nullable(), error: text.nullable(), url: text,
});
export const AddCommentWatch = z.object({ file: text, home: text });
export const RemovedCommentWatch = z.object({ removed: flag });

export const endpoints = {
  "GET /api/model": { name: "get_model", response: DefaultModel },
  "POST /api/model": { name: "set_model", body: ModelSelection, response: DefaultModel },
  "POST /api/model/refresh": { name: "refresh_model", response: DefaultModel },
  "GET /api/model/options": { name: "get_model_options", query: ModelOptionsQuery, response: ModelOptions },
  "GET /api/model-picks": { name: "get_model_picks", response: ModelPicks },
  "POST /api/model-picks/presets": { name: "save_model_preset", body: SaveModelPreset, response: ModelPicks },
  "POST /api/model-picks/presets/{id}/remove": { name: "remove_model_preset", response: ModelPicks },
  "POST /api/model-picks/favorites": { name: "toggle_model_favorite", body: ModelRoute, response: ModelPicks },
  "GET /api/sessions/{session}/model": { name: "get_session_model", response: SessionModel },
  "POST /api/sessions/{session}/model": { name: "set_session_model", body: ModelSelection, response: SessionModelResult },
  "GET /api/slack-judge": { name: "get_slack_judge", response: SlackJudge },
  "POST /api/slack-judge": { name: "set_slack_judge", body: SlackJudgeUpdate, response: SlackJudge },
  "GET /api/comment-judge": { name: "get_comment_judge", response: CommentJudge },
  "POST /api/comment-judge": { name: "set_comment_judge", body: ModelSelection, response: CommentJudge },
  "GET /api/comment-watch": { name: "list_comment_watches", response: CommentWatch.array() },
  "POST /api/comment-watch": { name: "add_comment_watch", body: AddCommentWatch, response: CommentWatch },
  "DELETE /api/comment-watch/{id}": { name: "remove_comment_watch", response: RemovedCommentWatch },
} as const;
