import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import getPort from 'get-port'
import { isEmpty } from 'lodash-es'
import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import prompts from 'prompts'
import colors from 'yoctocolors'
import { OAuthCallbackServer } from './oauth/callback.js'
import { McpOAuthClientProvider } from './oauth/provider.js'
import {
  createSpinner,
  formatDescription,
  getClaudeConfigPath,
  logger,
  populateURITemplateParts,
  prettyPrint,
  readJSONSchemaInputs,
  readPromptArgumentInputs,
} from './utils.js'

export function resolveRequestOptions(options = {}, serverConfig = {}) {
  const timeout = options.timeout ?? serverConfig.timeout
  if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0) {
    return { timeout }
  }
  return undefined
}

export function createTransportFromConfig(serverConfig, authProvider) {
  if (!serverConfig || typeof serverConfig !== 'object') {
    throw new Error('Invalid server config: expected an object')
  }

  if (serverConfig.url) {
    const parsedUrl = new URL(serverConfig.url)
    const transportType = String(serverConfig.type ?? serverConfig.transport ?? '')
      .trim()
      .toLowerCase()
    const transportOptions = {}
    if (authProvider) {
      transportOptions.authProvider = authProvider
    }
    if (serverConfig.headers && typeof serverConfig.headers === 'object' && !isEmpty(serverConfig.headers)) {
      transportOptions.requestInit = { headers: serverConfig.headers }
    }

    if (
      transportType === 'sse' ||
      (!transportType && parsedUrl.pathname.replace(/\/+$/, '').endsWith('/sse'))
    ) {
      return new SSEClientTransport(parsedUrl, transportOptions)
    }

    if (!transportType || transportType === 'http' || transportType === 'streamable-http' || transportType === 'streamablehttp') {
      return new StreamableHTTPClientTransport(parsedUrl, transportOptions)
    }

    throw new Error(`Unsupported transport type in server config: '${transportType}'`)
  }

  if (serverConfig.command) {
    const stdioConfig = { ...serverConfig }
    if (stdioConfig.env) {
      stdioConfig.env = { ...stdioConfig.env, PATH: process.env.PATH }
    }
    return new StdioClientTransport(stdioConfig)
  }

  throw new Error('Invalid server config: expected either "command" or "url"')
}

async function createClient() {
  const client = new Client({ name: 'mcp-cli', version: '1.0.0' }, { capabilities: {} })
  client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
    logger.debug('[server log]:', notification.params.data)
  })
  return client
}

async function listPrimitives(client, requestOptions) {
  const capabilities = client.getServerCapabilities()
  const primitives = []
  const promises = []
  if (capabilities.resources) {
    promises.push(
      client.listResources(undefined, requestOptions).then(({ resources }) => {
        resources.forEach((item) => primitives.push({ type: 'resource', value: item }))
      }),
    )
    promises.push(
      client.listResourceTemplates(undefined, requestOptions).then(({ resourceTemplates }) => {
        resourceTemplates.forEach((item) =>
          primitives.push({
            type: 'resource-template',
            value: item,
          }),
        )
      }),
    )
  }
  if (capabilities.tools) {
    promises.push(
      client.listTools(undefined, requestOptions).then(({ tools }) => {
        tools.forEach((item) => primitives.push({ type: 'tool', value: item }))
      }),
    )
  }
  if (capabilities.prompts) {
    promises.push(
      client.listPrompts(undefined, requestOptions).then(({ prompts }) => {
        prompts.forEach((item) => primitives.push({ type: 'prompt', value: item }))
      }),
    )
  }
  await Promise.all(promises)
  return primitives
}

async function connectServer(transport, options = {}) {
  const spinner = createSpinner('Connecting to server...')
  const requestOptions = resolveRequestOptions(options)

  let client
  try {
    client = await createClient()
    await client.connect(transport, requestOptions)
  } catch (err) {
    spinner.stop()
    throw err
  }

  const primitives = await listPrimitives(client, requestOptions)
  spinner.success(`Connected, server capabilities: ${Object.keys(client.getServerCapabilities()).join(', ')}`)

  while (true) {
    const { primitive } = await prompts(
      {
        name: 'primitive',
        type: 'autocomplete',
        message: 'Pick a primitive',
        choices: primitives.map((p) => ({
          title: colors.bold(p.type + '(' + p.value.name + ')'),
          description: formatDescription(p.value.description, options.compact),
          value: p,
        })),
      },
      {
        onCancel: async () => {
          await client.close()
          process.exit(0)
        },
      },
    )

    let result
    let spinner
    if (primitive.type === 'resource') {
      spinner = createSpinner(`Reading resource ${primitive.value.uri}...`)
      result = await client.readResource({ uri: primitive.value.uri }, requestOptions).catch((err) => {
        spinner.error(err.message)
        spinner = undefined
      })
    } else if (primitive.type === 'resource-template') {
      const expanded = await populateURITemplateParts(primitive.value.uriTemplate)
      if (expanded !== null) {
        spinner = createSpinner(`Reading resource ${expanded}...`)
        result = await client.readResource({ uri: expanded }, requestOptions).catch((err) => {
          spinner.error(err.message)
          spinner = undefined
        })
      } else {
        logger.log('\n')
      }
    } else if (primitive.type === 'tool') {
      const args = await readJSONSchemaInputs(primitive.value.inputSchema)
      spinner = createSpinner(`Using tool ${primitive.value.name}...`)
      result = await client.callTool({ name: primitive.value.name, arguments: args }, undefined, requestOptions).catch((err) => {
        spinner.error(err.message)
        spinner = undefined
      })
    } else if (primitive.type === 'prompt') {
      const args = await readPromptArgumentInputs(primitive.value.arguments)
      spinner = createSpinner(`Using prompt ${primitive.value.name}...`)
      result = await client.getPrompt({ name: primitive.value.name, arguments: args }, requestOptions).catch((err) => {
        spinner.error(err.message)
        spinner = undefined
      })
    }
    if (spinner) {
      spinner.success()
    }
    if (result) {
      prettyPrint(result)
      logger.log('\n')
    }
  }
}

async function readConfig(configFilePath, { silent = false } = {}) {
  if (!configFilePath || !existsSync(configFilePath)) {
    throw new Error(`Config file not found: ${configFilePath}`)
  }
  if (silent) {
    const config = await readFile(configFilePath, 'utf-8')
    return JSON.parse(config)
  }
  const spinner = createSpinner(`Loading config from ${configFilePath}`)
  const config = await readFile(configFilePath, 'utf-8')
  spinner.success()
  return JSON.parse(config)
}

async function pickServer(config) {
  const { server } = await prompts({
    name: 'server',
    type: 'autocomplete',
    message: 'Pick a server',
    choices: Object.keys(config.mcpServers).map((s) => ({
      title: s,
      value: s,
    })),
  })
  return server
}

export async function runWithCommand(command, args, env, options = {}) {
  const transport = new StdioClientTransport({ command, args, env })
  try {
    await connectServer(transport, options)
  } finally {
    await transport.close()
  }
}

export async function runWithConfigNonInteractive(configPath, serverName, command, target, argsString, options = {}) {
  try {
    const defaultConfigFile = getClaudeConfigPath()
    const config = await readConfig(configPath || defaultConfigFile, { silent: true })
    if (!config.mcpServers || isEmpty(config.mcpServers)) {
      throw new Error('No mcp servers found in config')
    }

    const serverConfig = config.mcpServers[serverName]
    if (!serverConfig) {
      throw new Error(`Server '${serverName}' not found in config`)
    }

    const requestOptions = resolveRequestOptions(options, serverConfig)
    const transport = createTransportFromConfig(serverConfig)
    const client = await createClient()
    await client.connect(transport, requestOptions)

    let result
    let args = {}

    if (argsString) {
      try {
        args = JSON.parse(argsString)
      } catch (err) {
        throw new Error(`Invalid JSON in --args: ${err.message}`)
      }
    }

    if (command === 'call-tool') {
      result = await client.callTool({ name: target, arguments: args }, undefined, requestOptions)
    } else if (command === 'read-resource') {
      result = await client.readResource({ uri: target }, requestOptions)
    } else if (command === 'get-prompt') {
      result = await client.getPrompt({ name: target, arguments: args }, requestOptions)
    }

    await client.close()
    console.log(JSON.stringify(result, null, 2))
  } catch (err) {
    console.error(JSON.stringify({ error: err.message }, null, 2))
    process.exit(1)
  }
}

export async function runWithConfig(configPath, options = {}) {
  const defaultConfigFile = getClaudeConfigPath()
  const config = await readConfig(configPath || defaultConfigFile)
  if (!config.mcpServers || isEmpty(config.mcpServers)) {
    throw new Error('No mcp servers found in config')
  }
  const server = await pickServer(config)
  const serverConfig = config.mcpServers[server]
  const mergedOptions = { ...options, timeout: options.timeout ?? serverConfig.timeout }

  if (serverConfig.url) {
    await connectRemoteServer(
      serverConfig.url,
      (authProvider) => createTransportFromConfig(serverConfig, authProvider),
      mergedOptions,
    )
    return
  }

  const transport = createTransportFromConfig(serverConfig)
  try {
    await connectServer(transport, mergedOptions)
  } finally {
    await transport.close()
  }
}

async function connectRemoteServer(uri, initialTransport, options = {}) {
  const oauthConfig = { port: await getPort({ port: 49153 }), path: '/oauth/callback' }
  const createTransport = () => {
    const serverId = crypto.createHash('sha256').update(uri).digest('hex')
    const oauthRedirectUrl = `http://127.0.0.1:${oauthConfig.port}${oauthConfig.path}`
    const authProvider = new McpOAuthClientProvider(serverId, oauthRedirectUrl)
    return initialTransport(authProvider)
  }
  const transport = createTransport()
  try {
    await connectServer(transport, options)
  } catch (err) {
    if (!(err instanceof UnauthorizedError)) {
      throw err
    }
    const spinner = createSpinner('Waiting for authorization...')
    const callbackServer = new OAuthCallbackServer()
    const authCode = await callbackServer.listenForCode(oauthConfig.port, oauthConfig.path)
    await transport.finishAuth(authCode)
    spinner.success('Authorization successful')
    // connect again with a new transport
    await connectServer(createTransport(), options)
  }
}

export async function runWithSSE(uri, options = {}) {
  await connectRemoteServer(uri, (authProvider) => new SSEClientTransport(new URL(uri), { authProvider }), options)
}

export async function runWithURL(uri, options = {}) {
  await connectRemoteServer(uri, (authProvider) => new StreamableHTTPClientTransport(new URL(uri), { authProvider }), options)
}
