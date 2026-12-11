# 签字范围更正：证书试点已退役

Grace 2026-11-30 明确：不验证签字证书；只需知道必签格是否有名字/内容，语言、花体及人工确认由操作员处理。BrokerDesk 不做姓名匹配、身份或签名真实性判断。

原商业证书试点、提供方配对夹具取得、封套/成员解析计划全部撤销，不再是开发或试点的前置条件。无需提供方样本，不联络、不上传或取得任何客户材料。本文件取代此前证书交接计划；不会改动现有签字日期/人工证据规则。

## 当前实际支持及缺口

- [现有 Auto/HAB 解析](../lib/signed-application-layout.ts)识别已支持的 OAF/CSIO 标题和业务字段文字/几何位置，但没有必签格定位/名单映射，未输出逐格存在性状态。标题含 signed 或文件名含签署平台名，不等于格子已填。
- [浏览器 PDF 入口](../lib/browser-pdf-adapter.ts)、[Node PDF 入口](../local-server/node-pdf-adapter.mjs)读取文字/页面几何与渲染数据，未向解析器提供 AcroForm/widget 的字段身份、必填属性或值。[页面模型](../lib/extraction-types.ts)也没有已核对的签字格结构。
- [人工签字确认](../lib/signed-verification.ts)及现有界面仍由操作员看原件后主动执行；文件/section 来源检查不做签字内容或姓名真实性鉴定。姓名资料核对属于现有独立流程，本轮不改。
- 目前不能可靠区分某个必签格内有内容、真正空白，或扁平化花体/无法辨读的笔迹。附近的日期、Signature 标签、姓名、空白页判断及格外文字均不足以回答这个问题。

因此本轮**没有新增自动格子检测功能**，没有新入口或格子映射，也没有把文字存在当作签字。现有支持模板不要求新提供方样本。若后续已有经核对的模板字段 ID/必签格关联，或原文件具有能读取且明确对应必签格的结构化控件，才可在独立小批中接入；不能为开发活动虚构坐标/字段名。

## 格子存在性边界（尚未实现）

| 可用输入 | 应输出 | 不能推断 |
|---|---|---|
| 已知必签格、明确结构化值且非纯空白 | 格内有内容，待人工确认 | 不限制罗马字符，不识别人名、不验证身份/笔迹/真实性 |
| 已知完整结构、明确为空且不是丢失的扁平化外观 | 明确空白 | 文字提取为空不等于格子空白 |
| 未知布局、映射缺失、扁平化/花体/无法判断、只有附近日期或标签 | 人工查看原件 | 不用 OCR/像素/ML 猜测，不添加提交或 Ready/Keyed 拦截 |

格内有内容不代表实际签完，也不提供完成时间。现有[日期面板](../components/keyin-date-panel.tsx)、[日期规则](../lib/keyin-date-review.ts)与保存服务保持原样：操作员核对来源、逐人实际日期及完整必签名单；换算 Toronto 自然日后取最后必签日；同日 binding 行为沿用现有规则。本轮不自动填签字、日期或状态，不把格子存在性接成业务证据。

## 操作员当前路径

1. 打开当前申请原件，逐一查看应签格，而不是只看文件名、附近标签或打印日期。
2. 自行确认不同语言、花体及实际填写内容；软件无法区分时保持人工检查，不将其称为明确空白。
3. 继续使用现有人工签字确认；实际签字日期另按原有日期证据流程核对，不从“格内有字”推时间。


## Retired experiment

The former synthetic certificate pilot is outside product scope and is not shipped. Its local historical files can be retained outside the repository. No provider sample or certificate validation is required. Broker manual review and current date rules remain separate.
