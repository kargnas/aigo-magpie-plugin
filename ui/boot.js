(async () => {
  await magpie.ready
  const options = await magpie.options.get()
  const port = options.port ?? globalThis.aigoPagePort
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid AIGO page port")
  location.replace(magpie.service || `http://127.0.0.1:${port}/`)
})()
