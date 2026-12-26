/** The wallet app, as an extension shows it to every page: announced on request, unless localStorage.noWallet. */
export async function installWallet(context, app, { rdns = 'test.wallet', name = 'TestWallet' } = {}) {
  await context.exposeFunction('__walletRequest', async (args) => {
    try {
      return { result: await app.provider.request(args) };
    } catch (err) {
      return { error: { code: err.code ?? -32603, message: err.message } };
    }
  });
  await context.addInitScript(([rdns, name]) => {
    const provider = {
      async request(args) {
        const r = await window.__walletRequest(args);
        if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code });
        return r.result;
      },
    };
    const info = Object.freeze({ uuid: 'test-wallet', name, icon: 'data:,', rdns });
    window.addEventListener('eip6963:requestProvider', () => {
      if (localStorage.getItem('noWallet')) return;
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
    });
  }, [rdns, name]);
}
