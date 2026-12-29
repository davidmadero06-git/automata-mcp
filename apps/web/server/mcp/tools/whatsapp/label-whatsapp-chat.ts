import { z } from 'zod'
import { chatJidSchema } from '~~/server/utils/chat-jid'

/** Write tool: `sendWhatsApp` refuses a chat outside the token's scope. */
export default defineKindTool({
  name: 'label-whatsapp-chat',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Adds or removes a label on a chat.',
  title: 'Label a WhatsApp chat',
  optIn: true,
  description:
    'Add a label to a chat or remove it (WhatsApp Business accounts). Pass the chat `jid` from list-chats and '
    + 'the `labelId` from list-whatsapp-labels. Only call this when the user asks.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    jid: chatJidSchema.describe('Chat identifier from list-chats, exactly as returned'),
    labelId: z.string().min(1),
    action: z.enum(['add', 'remove']),
  },
  handler: async ({ jid, labelId, action }) => {
    await sendWhatsApp('/label/handleLabel', jid, { number: jid, labelId, action })
    return { jid, labelId, action }
  },
})
