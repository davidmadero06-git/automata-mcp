/** Read tool: the account's WhatsApp Business labels. */
export default defineKindTool({
  name: 'list-whatsapp-labels',
  kind: 'whatsapp',
  category: 'read',
  summary: 'Lists the labels of a WhatsApp Business account.',
  title: 'List WhatsApp labels',
  description:
    'List the labels of the connected WhatsApp Business account: id, name and color (0–19). '
    + 'Use the ids with edit-whatsapp-label and label-whatsapp-chat.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {},
  handler: async () => {
    const { instance } = useMcpAuth()
    return { labels: await useEvolutionClient()(`/label/findLabels/${encodeURIComponent(instance.name)}`) }
  },
})
