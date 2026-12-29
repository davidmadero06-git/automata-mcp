import { z } from 'zod'

/** Write tool: labels belong to the whole account, not to one chat, so it is opt-in. */
export default defineKindTool({
  name: 'edit-whatsapp-label',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Creates, renames, recolors or deletes WhatsApp labels.',
  title: 'Edit WhatsApp label',
  optIn: true,
  description:
    'Create, rename, recolor or delete a label of the WhatsApp Business account. To create one, pass `name` and '
    + 'no `labelId`. To change or delete one, pass its `labelId` from list-whatsapp-labels. Deleting removes the '
    + 'label from every chat. Only call this when the user asks.',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    labelId: z.string().min(1).optional().describe('Label to change; omit to create a new one'),
    name: z.string().min(1).max(100).optional(),
    color: z.number().int().min(0).max(19).optional(),
    delete: z.boolean().optional(),
  },
  handler: async (body) => {
    const { instance } = useMcpAuth()
    return await useEvolutionClient()<Record<string, unknown>>(`/label/editLabel/${encodeURIComponent(instance.name)}`, {
      method: 'POST',
      body,
    })
  },
})
