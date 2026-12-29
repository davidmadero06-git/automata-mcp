import { z } from 'zod'
import { chatJidSchema } from '~~/server/utils/chat-jid'

type LabeledChat = { remoteJid: string, phoneJid?: string, labels: string[] }
type Label = { id: string, name: string }

/** Read tool. A scoped token only sees the chats it holds, by literal JID. */
export default defineKindTool({
  name: 'get-whatsapp-chat-labels',
  kind: 'whatsapp',
  category: 'read',
  summary: 'Lists the labels assigned to chats.',
  title: 'Get WhatsApp chat labels',
  description:
    'List which labels are assigned to chats (WhatsApp Business accounts). Pass a chat `jid` from list-chats '
    + 'to ask about one chat, or nothing for every labeled chat; an empty list means no label is recorded. '
    + 'This is what the connector has recorded, including its own changes: it is not proof that the phone shows them.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    jid: chatJidSchema.optional().describe('Chat identifier from list-chats, exactly as returned'),
  },
  handler: async ({ jid }) => {
    const { instance, scope } = useMcpAuth()
    const wanted = jid ? expandChat(scope, await lidLinks(instance), jid).jids : undefined
    const client = useEvolutionClient()
    const name = encodeURIComponent(instance.name)
    const [rows, labels] = await Promise.all([
      client<LabeledChat[]>(`/label/findChatLabels/${name}`),
      client<Label[]>(`/label/findLabels/${name}`),
    ])
    const names = new Map(labels.map(label => [label.id, label.name]))

    const chats = rows
      .filter(row => scope.allChats || scope.chatJids.includes(row.remoteJid))
      .filter(row => !wanted || wanted.includes(row.remoteJid) || (row.phoneJid !== undefined && wanted.includes(row.phoneJid)))
      .map(row => ({
        jid: row.remoteJid,
        ...(row.phoneJid && { phoneJid: row.phoneJid }),
        labels: row.labels.map(id => ({ id, name: names.get(id) })),
      }))

    return { count: chats.length, chats }
  },
})
