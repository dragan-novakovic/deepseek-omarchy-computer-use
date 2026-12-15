/** Attach captured images to the model conversation when the profile supports it. @module image */
import { messageOf } from './exec.js'

/**
 * Store a screenshot as an attachment and prepare the model-facing image.
 * @param {object} ctx Plugin context.
 * @param {object} execution Tool execution.
 * @param {Buffer} png Captured PNG bytes.
 * @param {string} name Display name for the attachment.
 * @param {'image/png' | 'image/jpeg'} [mediaType] Image format of the capture.
 * @returns {Promise<{kind: 'image', ref: object, image: {data: Uint8Array, width: number, height: number, mediaType: string}} | {kind: 'path', reason: string}>}
 */
export async function prepareImage(ctx, execution, png, name, mediaType = 'image/png') {
  const attachments = ctx.get?.('attachments')
  const llm = ctx.get?.('llm')
  if (!attachments || !llm) return { kind: 'path', reason: 'this profile has no attachment store' }
  const agent = execution.agent
  const routed = agent?.session?.requestHeader?.()?.config
  const provider = routed?.provider ?? agent?.options?.provider
  const model = routed?.model ?? agent?.options?.model
  if (!provider || !model) return { kind: 'path', reason: 'the active model route is unknown' }
  let info
  try {
    info = await llm.resolveModelInfo(provider, model, execution.signal)
  } catch (error) {
    return { kind: 'path', reason: `the model route could not be resolved: ${messageOf(error)}` }
  }
  if (!info?.inputModalities?.includes('image')) {
    return { kind: 'path', reason: `model ${model} does not declare image input` }
  }
  try {
    const [ref] = await attachments.saveImages([{
      data: new Uint8Array(png.buffer, png.byteOffset, png.byteLength),
      mediaType,
      name,
    }])
    const target = llm.imageRequestTarget(provider, model, ref)
    const image = await attachments.readImageRequest(ref, target, execution.signal)
    return { kind: 'image', ref, image }
  } catch (error) {
    return { kind: 'path', reason: `the screenshot could not be attached: ${messageOf(error)}` }
  }
}
