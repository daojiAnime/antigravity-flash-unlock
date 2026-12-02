(function (root, factory) {
  const exported = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = exported;
  }
  if (root && typeof root === 'object') {
    root.__AGFlashUnlockCore = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_COMPACT_THRESHOLD = 60;
  const MIN_COMPACT_THRESHOLD = 20;
  const MAX_COMPACT_THRESHOLD = 99;

  // 仅保留服务端已验证可用的 Gemini 3.8 Flash (Tiered / MODEL_PLACEHOLDER_M322 / 1322)
  const HIDDEN_RESTORED_MODEL_GROUPS = Object.freeze([
    Object.freeze({
      groupKey: 'gemini-3.8-flash-tiered',
      displayName: 'Gemini 3.8 Flash',
      tagDescription: 'Fast and efficient Gemini 3.8 Flash (Tiered)',
      variants: Object.freeze([
        Object.freeze({
          label: 'Gemini 3.8 Flash',
          modelId: 'gemini-3.8-flash-tiered',
          enumName: 'MODEL_PLACEHOLDER_M322',
          enumValue: 1322,
          thinkingSuffix: 'tiered',
          thinkingDisplayName: 'Tiered'
        })
      ])
    })
  ]);

  const ORCHESTRATOR_RESTORED_MODEL_IDS = Object.freeze([
    'gemini-3.8-flash-tiered'
  ]);

  function normalizeCompactSettings(raw = {}) {
    const src = (raw && typeof raw === 'object') ? raw : {};
    const autoCompactEnabled = src.autoCompactEnabled !== undefined
      ? Boolean(src.autoCompactEnabled)
      : true;
    const n = Number(src.autoCompactThreshold);
    const autoCompactThreshold = (Number.isFinite(n) && n >= MIN_COMPACT_THRESHOLD && n <= MAX_COMPACT_THRESHOLD)
      ? Math.round(n)
      : DEFAULT_COMPACT_THRESHOLD;
    return { autoCompactEnabled, autoCompactThreshold };
  }

  function validateCompactThreshold(val) {
    const n = Number(val);
    if (!Number.isInteger(n) || n < MIN_COMPACT_THRESHOLD || n > MAX_COMPACT_THRESHOLD) {
      return { ok: false, error: `自动压缩阈值须为 ${MIN_COMPACT_THRESHOLD}~${MAX_COMPACT_THRESHOLD} 的整数 (%)` };
    }
    return { ok: true, threshold: n };
  }

  function findGeminiTemplateModelConfig(configs) {
    if (!Array.isArray(configs) || !configs.length) return null;
    const isNonOrch = (c) => !/^orchestrator\b/i.test(String(c?.label || '').trim());
    return configs.find(c => isNonOrch(c) && /gemini.*hydrogen/i.test(`${c?.label || ''} ${c?.modelId || ''}`))
      || configs.find(c => isNonOrch(c) && /gemini.*neon/i.test(`${c?.label || ''} ${c?.modelId || ''}`))
      || configs.find(c => isNonOrch(c) && /gemini/i.test(`${c?.label || ''} ${c?.modelId || ''}`))
      || configs[0];
  }

  function hasModelVariantInConfigs(configs, variant) {
    const targetId = String(variant.modelId || '').toLowerCase();
    const targetLabel = String(variant.label || '').trim().toLowerCase();
    for (const c of configs) {
      if (!c || typeof c !== 'object') continue;
      if (c.modelOrAlias?.model === variant.enumName) return true;
      if (c.modelOrAlias?.choice?.case === 'model' && c.modelOrAlias?.choice?.value === variant.enumValue) return true;
      if (targetId && String(c.modelId || '').toLowerCase() === targetId) return true;
      if (targetLabel && String(c.label || '').trim().toLowerCase() === targetLabel) return true;
    }
    return false;
  }

  function injectHiddenModelsIntoCascadeConfig(cmcd, options = {}) {
    if (!cmcd || typeof cmcd !== 'object') return { changed: false, data: cmcd };
    const existingConfigs = Array.isArray(cmcd.clientModelConfigs) ? cmcd.clientModelConfigs : null;
    if (!existingConfigs || existingConfigs.length === 0) return { changed: false, data: cmcd };

    const groups = Array.isArray(options.groups) && options.groups.length
      ? options.groups
      : HIDDEN_RESTORED_MODEL_GROUPS;
    const detectedRedux = existingConfigs.some(c => c && typeof c.modelOrAlias?.choice === 'object');
    const format = options.format === 'redux' || options.format === 'wire'
      ? options.format
      : (detectedRedux ? 'redux' : 'wire');

    const template = findGeminiTemplateModelConfig(existingConfigs);
    const addedConfigs = [];
    const labelsToInsert = [];

    for (const grp of groups) {
      for (const variant of (grp.variants || [])) {
        if (hasModelVariantInConfigs(existingConfigs, variant)) continue;
        if (format === 'redux') {
          const baseAlias = template?.modelOrAlias && typeof template.modelOrAlias === 'object'
            ? { ...template.modelOrAlias, choice: { case: 'model', value: variant.enumValue } }
            : { choice: { case: 'model', value: variant.enumValue } };
          const clonedMime = template?.supportedMimeTypes && typeof template.supportedMimeTypes === 'object'
            ? { ...template.supportedMimeTypes }
            : {};
          const clonedQuota = template?.quotaInfo && typeof template.quotaInfo === 'object'
            ? { ...template.quotaInfo }
            : undefined;
          const entry = {
            ...(template || {}),
            label: variant.label,
            modelOrAlias: baseAlias,
            modelId: variant.modelId,
            disabled: false,
            tagTitle: '',
            tagDescription: grp.tagDescription || '',
            supportedMimeTypes: clonedMime,
            contextWindowOptions: []
          };
          if (clonedQuota) entry.quotaInfo = clonedQuota;
          if (Array.isArray(template?.allowedTiers)) entry.allowedTiers = [...template.allowedTiers];
          addedConfigs.push(entry);
        } else {
          const entry = {
            label: variant.label,
            modelOrAlias: { model: variant.enumName },
            modelId: variant.modelId,
            supportsImages: template?.supportsImages !== undefined ? Boolean(template.supportsImages) : true,
            tagDescription: grp.tagDescription || ''
          };
          if (Array.isArray(template?.allowedTiers)) entry.allowedTiers = [...template.allowedTiers];
          if (template?.quotaInfo && typeof template.quotaInfo === 'object') entry.quotaInfo = { ...template.quotaInfo };
          if (template?.supportedMimeTypes && typeof template.supportedMimeTypes === 'object') {
            entry.supportedMimeTypes = { ...template.supportedMimeTypes };
          }
          addedConfigs.push(entry);
        }
        labelsToInsert.push(variant.label);
      }
    }

    let changed = addedConfigs.length > 0;
    const nextConfigs = addedConfigs.length ? [...existingConfigs, ...addedConfigs] : existingConfigs;

    let nextSorts = cmcd.clientModelSorts;
    if (Array.isArray(cmcd.clientModelSorts) && cmcd.clientModelSorts.length > 0) {
      const allGroupLabels = [];
      for (const grp of groups) {
        for (const v of (grp.variants || [])) allGroupLabels.push(v.label);
      }
      const targetSortIdx = cmcd.clientModelSorts.findIndex(s => Array.isArray(s?.groups) && s.groups.some(g => Array.isArray(g?.modelLabels)));
      if (targetSortIdx >= 0) {
        const targetSort = cmcd.clientModelSorts[targetSortIdx];
        const targetGrpIdx = targetSort.groups.findIndex(g => Array.isArray(g?.modelLabels));
        const origLabels = targetSort.groups[targetGrpIdx].modelLabels;
        const missingSortLabels = (labelsToInsert.length ? labelsToInsert : allGroupLabels)
          .filter(lbl => !origLabels.includes(lbl) && nextConfigs.some(c => c?.label === lbl));
        if (missingSortLabels.length > 0) {
          let insertAt = -1;
          for (let i = 0; i < origLabels.length; i++) {
            if (/^Gemini\s+\d/i.test(String(origLabels[i] || '').trim())) insertAt = i + 1;
          }
          const updatedLabels = insertAt >= 0
            ? [...origLabels.slice(0, insertAt), ...missingSortLabels, ...origLabels.slice(insertAt)]
            : [...origLabels, ...missingSortLabels];
          const updatedGroups = targetSort.groups.map((g, idx) => (idx === targetGrpIdx ? { ...g, modelLabels: updatedLabels } : g));
          nextSorts = cmcd.clientModelSorts.map((s, idx) => (idx === targetSortIdx ? { ...s, groups: updatedGroups } : s));
          changed = true;
        }
      }
    }

    let nextGroupedModels = cmcd.groupedModels;
    const existingGrouped = (cmcd.groupedModels && typeof cmcd.groupedModels === 'object') ? cmcd.groupedModels : null;
    const sampleGroupedVal = existingGrouped ? Object.values(existingGrouped).find(v => v && typeof v === 'object') : null;
    const sampleLevelVal = Array.isArray(sampleGroupedVal?.supportedThinkingLevels) ? sampleGroupedVal.supportedThinkingLevels[0] : null;
    for (const grp of groups) {
      if (existingGrouped && existingGrouped[grp.groupKey]) continue;
      const presentVariants = (grp.variants || []).filter(v => nextConfigs.some(c => String(c?.modelId || '').toLowerCase() === v.modelId));
      if (presentVariants.length < 2) continue;
      const order = Array.isArray(grp.thinkingLevelsOrder) ? grp.thinkingLevelsOrder : presentVariants.map(v => v.thinkingSuffix);
      const levels = [];
      for (const suffix of order) {
        const v = presentVariants.find(item => item.thinkingSuffix === suffix);
        if (!v) continue;
        levels.push({
          ...(format === 'redux' && sampleLevelVal?.$typeName ? { $typeName: sampleLevelVal.$typeName } : {}),
          thinkingSuffix: v.thinkingSuffix,
          thinkingDisplayName: v.thinkingDisplayName
        });
      }
      if (levels.length >= 2) {
        if (nextGroupedModels === cmcd.groupedModels) {
          nextGroupedModels = existingGrouped ? { ...existingGrouped } : {};
        }
        nextGroupedModels[grp.groupKey] = {
          ...(format === 'redux' && sampleGroupedVal?.$typeName ? { $typeName: sampleGroupedVal.$typeName } : {}),
          displayName: grp.displayName,
          supportedThinkingLevels: levels
        };
        changed = true;
      }
    }

    if (!changed) return { changed: false, data: cmcd };
    return {
      changed: true,
      data: {
        ...cmcd,
        clientModelConfigs: nextConfigs,
        ...(nextSorts !== undefined ? { clientModelSorts: nextSorts } : {}),
        ...(nextGroupedModels !== undefined ? { groupedModels: nextGroupedModels } : {})
      }
    };
  }

  function patchGetUserStatusJsonObject(payload, options = {}) {
    if (!payload || typeof payload !== 'object') return { changed: false, data: payload };
    if (payload.userStatus && typeof payload.userStatus === 'object' && payload.userStatus.cascadeModelConfigData) {
      const patched = injectHiddenModelsIntoCascadeConfig(payload.userStatus.cascadeModelConfigData, options);
      if (!patched.changed) return { changed: false, data: payload };
      return {
        changed: true,
        data: {
          ...payload,
          userStatus: {
            ...payload.userStatus,
            cascadeModelConfigData: patched.data
          }
        }
      };
    }
    if (payload.cascadeModelConfigData) {
      const patched = injectHiddenModelsIntoCascadeConfig(payload.cascadeModelConfigData, options);
      if (!patched.changed) return { changed: false, data: payload };
      return {
        changed: true,
        data: {
          ...payload,
          cascadeModelConfigData: patched.data
        }
      };
    }
    return { changed: false, data: payload };
  }

  function patchGetMendelFlagsJsonObject(payload, options = {}) {
    if (!payload || typeof payload !== 'object') return { changed: false, data: payload };
    const exps = payload.experimentConfig?.experiments;
    if (!Array.isArray(exps) || exps.length === 0) return { changed: false, data: payload };

    const addIds = Array.isArray(options.modelIds) && options.modelIds.length
      ? options.modelIds
      : ORCHESTRATOR_RESTORED_MODEL_IDS;
    const idx = exps.findIndex(e => e && typeof e === 'object' && e.keyString === 'orchestrator-model-roles' && !e.disabled);
    if (idx < 0) return { changed: false, data: payload };

    const target = exps[idx];
    const isPayloadOneof = target.payload && target.payload.case === 'string' && typeof target.payload.value === 'string';
    const rawStr = typeof target.string === 'string' ? target.string : (isPayloadOneof ? target.payload.value : null);
    if (!rawStr) return { changed: false, data: payload };

    let parsed;
    try {
      parsed = JSON.parse(rawStr);
    } catch {
      return { changed: false, data: payload };
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.orchestrators) || !Array.isArray(parsed.executors)) {
      return { changed: false, data: payload };
    }

    const nextOrch = [...parsed.orchestrators];
    const nextExec = [...parsed.executors];
    let changed = false;
    for (const id of addIds) {
      if (!nextOrch.includes(id)) {
        nextOrch.push(id);
        changed = true;
      }
      if (!nextExec.includes(id)) {
        nextExec.push(id);
        changed = true;
      }
    }
    if (!changed) return { changed: false, data: payload };

    const updatedJsonStr = JSON.stringify({
      ...parsed,
      orchestrators: nextOrch,
      executors: nextExec
    });
    const nextTarget = isPayloadOneof
      ? { ...target, payload: { ...target.payload, value: updatedJsonStr } }
      : { ...target, string: updatedJsonStr };
    const nextExps = exps.map((e, i) => (i === idx ? nextTarget : e));
    return {
      changed: true,
      data: {
        ...payload,
        experimentConfig: {
          ...payload.experimentConfig,
          experiments: nextExps
        }
      }
    };
  }

  function patchGrpcWebJsonBytes(inputBytes, jsonPatcher) {
    if (!inputBytes || !ArrayBuffer.isView(inputBytes) || inputBytes.byteLength < 5 || typeof jsonPatcher !== 'function') {
      return { changed: false, bytes: inputBytes };
    }
    const bytes = new Uint8Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength);
    if (typeof TextDecoder !== 'function' || typeof TextEncoder !== 'function') {
      return { changed: false, bytes };
    }
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const outChunks = [];
    let offset = 0;
    let changed = false;

    while (offset + 5 <= bytes.length) {
      const flags = bytes[offset];
      const frameLen = (
        ((bytes[offset + 1] << 24) >>> 0) +
        (bytes[offset + 2] << 16) +
        (bytes[offset + 3] << 8) +
        bytes[offset + 4]
      );
      if (offset + 5 + frameLen > bytes.length) {
        return { changed: false, bytes };
      }
      const frameBody = bytes.subarray(offset + 5, offset + 5 + frameLen);
      let nextBody = frameBody;
      if (flags === 0) {
        try {
          const parsed = JSON.parse(decoder.decode(frameBody));
          const res = jsonPatcher(parsed);
          if (res?.changed) {
            nextBody = encoder.encode(JSON.stringify(res.data));
            changed = true;
          }
        } catch {
          return { changed: false, bytes };
        }
      }
      const framed = new Uint8Array(5 + nextBody.length);
      framed[0] = flags;
      const nLen = nextBody.length >>> 0;
      framed[1] = (nLen >>> 24) & 0xff;
      framed[2] = (nLen >>> 16) & 0xff;
      framed[3] = (nLen >>> 8) & 0xff;
      framed[4] = nLen & 0xff;
      framed.set(nextBody, 5);
      outChunks.push(framed);
      offset += 5 + frameLen;
    }

    if (offset !== bytes.length || !changed) {
      return { changed: false, bytes };
    }
    const totalLen = outChunks.reduce((sum, c) => sum + c.length, 0);
    const out = new Uint8Array(totalLen);
    let writePos = 0;
    for (const chunk of outChunks) {
      out.set(chunk, writePos);
      writePos += chunk.length;
    }
    return { changed: true, bytes: out };
  }

  function patchGetUserStatusGrpcWebBytes(inputBytes, options = {}) {
    return patchGrpcWebJsonBytes(inputBytes, (obj) => patchGetUserStatusJsonObject(obj, options));
  }

  function patchGetMendelFlagsGrpcWebBytes(inputBytes, options = {}) {
    return patchGrpcWebJsonBytes(inputBytes, (obj) => patchGetMendelFlagsJsonObject(obj, options));
  }

  function posInt(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function extractModelCapDetails(data) {
    const out = {};
    const modelsObj = data?.response?.models || data?.models;
    if (!modelsObj || typeof modelsObj !== 'object') return out;
    const entries = Array.isArray(modelsObj)
      ? modelsObj.map(item => [item?.model || item?.modelId || '', item])
      : Object.entries(modelsObj);
    for (const [entryKey, d] of entries) {
      if (!d || typeof d !== 'object') continue;
      const rawId = String(d.model || d.modelId || entryKey || '').trim();
      const maxTokens = posInt(d.maxTokens);
      if (!maxTokens) continue;
      const maxOutputTokens = posInt(d.maxOutputTokens) || 65536;
      const detail = { maxTokens, maxOutputTokens };
      const k1 = rawId.toLowerCase().replace(/^model_/, '');
      const k2 = String(entryKey || '').trim().toLowerCase().replace(/^model_/, '');
      if (k1) out[k1] = detail;
      if (k2) out[k2] = detail;
    }
    return out;
  }

  function extractModelCapabilitiesMap(data) {
    const details = extractModelCapDetails(data);
    const out = {};
    for (const [k, v] of Object.entries(details)) {
      out[k] = v.maxTokens;
    }
    return out;
  }

  function computeCheckpointTokenLimit(modelCap, thresholdPct = DEFAULT_COMPACT_THRESHOLD) {
    const pct = normalizeCompactSettings({ autoCompactThreshold: thresholdPct }).autoCompactThreshold;
    const maxTokens = posInt(typeof modelCap === 'object' && modelCap ? modelCap.maxTokens : modelCap) || 1000000;
    const maxOutputTokens = posInt(typeof modelCap === 'object' && modelCap ? modelCap.maxOutputTokens : null) || 128000;
    const reserve = Math.max(maxOutputTokens, 40000);
    const usableBudget = Math.max(16384, maxTokens - reserve);
    const targetLimit = Math.max(16384, Math.min(usableBudget, Math.floor((maxTokens * pct) / 100)));
    return { targetLimit, usableBudget, maxTokens, thresholdPct: pct };
  }

  function isCompactSlashRequest(req) {
    const items = Array.isArray(req?.items) ? req.items : [];
    for (const it of items) {
      const sc = it?.chunk?.case === 'item'
        ? it?.chunk?.value?.scopeItem?.case === 'slashCommand' ? it.chunk.value.scopeItem.value : null
        : (it?.item?.slashCommand || it?.slashCommand || null);
      const name = String(sc?.info?.name || '').trim().toLowerCase();
      if (name === 'compact' || name === '/compact') return true;
    }
    return false;
  }

  function resolvePlanModelKey(req) {
    const pc = req?.cascadeConfig?.plannerConfig;
    if (!pc || typeof pc !== 'object') return null;
    const raw = pc.planModel ?? pc.requestedModel?.choice?.value ?? pc.requestedModel?.model ?? null;
    if (raw === null || raw === undefined || raw === 0 || raw === '') return null;
    return String(raw).trim().toLowerCase().replace(/^model_/, '');
  }

  function applyCheckpointConfigToSendRequest(req, settings, modelCapDetails = {}) {
    if (!req || typeof req !== 'object' || !req.cascadeConfig || typeof req.cascadeConfig !== 'object') {
      return { changed: false, req, targetLimit: null };
    }
    const norm = normalizeCompactSettings(settings || {});
    if (!norm.autoCompactEnabled || isCompactSlashRequest(req)) {
      return { changed: false, req, targetLimit: null };
    }
    const modelKey = resolvePlanModelKey(req);
    const modelCap = (modelKey && modelCapDetails[modelKey]) || null;
    const { targetLimit } = computeCheckpointTokenLimit(modelCap, norm.autoCompactThreshold);
    const prevCk = req.cascadeConfig.checkpointConfig && typeof req.cascadeConfig.checkpointConfig === 'object'
      ? req.cascadeConfig.checkpointConfig
      : {};
    const nextCk = {
      ...prevCk,
      $typeName: prevCk.$typeName || 'exa.cortex_pb.CheckpointConfig',
      enabled: true,
      maxTokenLimit: targetLimit
    };
    const nextReq = {
      ...req,
      cascadeConfig: {
        ...req.cascadeConfig,
        checkpointConfig: nextCk
      }
    };
    return { changed: true, req: nextReq, targetLimit };
  }

  function buildCompactSlashRpcRequest(cascadeId, cascadeConfig) {
    return {
      $typeName: 'exa.language_server_pb.SendUserCascadeMessageRequest',
      cascadeId: String(cascadeId || ''),
      items: [
        {
          $typeName: 'exa.codeium_common_pb.TextOrScopeItem',
          chunk: {
            case: 'item',
            value: {
              $typeName: 'exa.codeium_common_pb.ContextScopeItem',
              scopeItem: {
                case: 'slashCommand',
                value: {
                  $typeName: 'exa.codeium_common_pb.SlashCommandScopeItem',
                  info: {
                    $typeName: 'exa.codeium_common_pb.SlashCommandInfo',
                    name: 'compact',
                    type: 1
                  },
                  argumentValues: {}
                }
              }
            }
          }
        }
      ],
      ...(cascadeConfig ? { cascadeConfig } : {})
    };
  }

  function summarizeGeneratorContext(rows, modelCapsMap = {}, prevCtx = null) {
    const list = Array.isArray(rows) ? rows : (rows ? [rows] : []);
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i]?.chatModel;
      if (!m || typeof m !== 'object') continue;
      const lastRetry = Array.isArray(m.retryInfos) && m.retryInfos.length ? m.retryInfos[m.retryInfos.length - 1] : null;
      const hasError = Boolean(lastRetry?.error || m.error);
      const usage = lastRetry ? lastRetry.usage : m.usage;
      const inp = posInt(usage?.inputTokens) || 0;
      const cw = posInt(usage?.cacheCreationInputTokens ?? usage?.cacheWriteTokens ?? usage?.cacheWriteInputTokens) || 0;
      const cr = posInt(usage?.cacheReadTokens) || 0;
      const out = posInt(usage?.outputTokens) || 0;
      const hasInput = (inp + cw + cr) > 0;
      let actual = (hasInput && !hasError) ? (inp + cw + cr + out) : null;
      if (actual === null && prevCtx && prevCtx.actual != null) {
        actual = prevCtx.actual;
      }
      const cwm = m.chatStartMetadata?.contextWindowMetadata;
      const estimate = posInt(cwm?.estimatedTokensUsed) || prevCtx?.estimate || null;
      const rawModelKey = String(m.model || m.modelOrAlias?.model || m.responseModel || '').trim().toLowerCase().replace(/^model_/, '');
      const capMax = (rawModelKey && posInt(modelCapsMap[rawModelKey])) || null;
      const budget = posInt(cwm?.maxContextTokens) || capMax || prevCtx?.budget || null;
      const effectiveActual = actual ?? estimate;
      const pct = (effectiveActual != null && budget && budget > 0)
        ? Number(((effectiveActual / budget) * 100).toFixed(1))
        : null;
      const model = m.modelDisplayName || m.responseModel || m.model || prevCtx?.model || '';
      const streaming = Boolean(m.streaming || (!m.timeToFirstToken && !m.streamingDuration && !hasError && !hasInput));
      return {
        actual: effectiveActual,
        rawActual: actual,
        estimate,
        budget,
        pct,
        model,
        streaming
      };
    }
    return prevCtx || null;
  }

  return {
    DEFAULT_COMPACT_THRESHOLD,
    MIN_COMPACT_THRESHOLD,
    MAX_COMPACT_THRESHOLD,
    HIDDEN_RESTORED_MODEL_GROUPS,
    ORCHESTRATOR_RESTORED_MODEL_IDS,
    normalizeCompactSettings,
    validateCompactThreshold,
    injectHiddenModelsIntoCascadeConfig,
    patchGetUserStatusJsonObject,
    patchGetMendelFlagsJsonObject,
    patchGrpcWebJsonBytes,
    patchGetUserStatusGrpcWebBytes,
    patchGetMendelFlagsGrpcWebBytes,
    extractModelCapDetails,
    extractModelCapabilitiesMap,
    computeCheckpointTokenLimit,
    applyCheckpointConfigToSendRequest,
    buildCompactSlashRpcRequest,
    summarizeGeneratorContext
  };
});
