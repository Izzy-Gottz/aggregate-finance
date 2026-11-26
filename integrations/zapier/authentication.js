const { baseUrl, connectionLabel, DEFAULT_BASE } = require('./lib')

module.exports = {
  type: 'custom',
  fields: [
    {
      key: 'api_key',
      label: 'Aggregate key',
      type: 'password',
      required: true,
      helpText: 'In Aggregate, open **Connect your AI → A key for a bot**, name it, choose **Make a key** and paste it here (`agfn_live_…`). The key is read-only and expires after 90 days unless you change that; then make a new one. [How to make a key](https://docs.aggregate.finance/connect-your-ai)',
    },
    {
      key: 'base_url',
      label: 'Server address',
      type: 'string',
      required: false,
      default: DEFAULT_BASE,
      helpText: `Leave as ${DEFAULT_BASE} unless you run Aggregate on your own server (an https:// address).`,
    },
  ],
  test: (z, bundle) => z.request({ url: `${baseUrl(bundle)}/v1/whoami` }).then((r) => {
    const me = r.data !== undefined ? r.data : r.json
    return { ...me, label: connectionLabel(me) }
  }),
  // Who the key acts for and which companies it sees (never the key, and not the key's own name, which is often "Zapier").
  connectionLabel: '{{label}}',
}
