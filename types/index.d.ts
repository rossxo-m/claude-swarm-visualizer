/** One live agent of this session, as the pane keeps it. */
export type SwarmAgent = {
  id: string
  parentId?: string
  type: string
  description: string
  label: string
  status: string
  model?: string
  /** The effort its last request carried, else the one set for it; absent when it takes the session's. */
  effort?: string | number
  tokenCount: number
  contextWindowSize?: number
  tokenSamples: number[]
  startTime: number
  /** When the pane first saw it finished: its run time stops counting here. */
  endedAt?: number
  costUsd?: number
  /** A workflow's agent: its run's id, and the stage its label names (empty for none). */
  run?: string
  stage?: string
  /** Its run's name, the script's `meta.name`, once the Workflow call has answered with it. */
  runName?: string
}

export type Activity = {
  /** The tool running now, the latest begun of several, if any. */
  current?: string
  /** Every tool running now, in the order they began. */
  open?: string[]
  /** Tool calls made so far. */
  calls: number
  /** Last tool finished. */
  last?: string
  lastAt?: number
}

export type FeedItem = {
  at: number
  agent: string
  tool: string
  /** Where the call went (a folder, Web, another agent), and what kind of action it was. */
  place?: string
  kind?: number
}

/**
 * One thing that came into this chat (way 0) or went out of it (way 1): a
 * person's message, one typed while it was busy, a message from or to another
 * chat, a chat it started or proposed, a document or file it read or wrote.
 */
export type FlowEntry = {
  at: number
  way: 0 | 1
  kind: 'prompt' | 'queued' | 'chat' | 'proposal' | 'doc' | 'file'
  label: string
  n: number
  /** A queued message not yet taken, or a proposed chat not yet started. */
  isWaiting?: boolean
}

/** The calls this session has made to one place: a folder, the web, another agent. */
export type PlaceTally = {
  /** Which mark its tile carries. */
  mark: number
  calls: number
  /** Calls by kind of action, in the order the pane lists the kinds. */
  kinds: number[]
}

/** One call just made: the streak from its agent to its place. */
export type CallFlight = { at: number; agent: string; place: string; kind: number }

export type ViewMode = 'live' | 'chats' | 'replay' | 'history'

/** Which screen the pane shows, and the chat list's filters. */
export type View = {
  mode: ViewMode
  query: string
  page: number
  isSwarmsOnly: boolean
  /** The list's order: newest first, or the biggest swarms first. */
  sort: 'recent' | 'agents'
  /** Which tool's chats the list and the history show. */
  tool: 'all' | 'claude' | 'codex' | 'antigravity' | 'cursor'
  /** Which machine's chats they show; empty for every machine. */
  host: string
  /** Which account's chats they show, as tool:account; empty or absent for every account. */
  account?: string
  /** Which desktop sidebar section's chats they show; empty or absent for every section. */
  section?: string
  /** What a disc on the history map stands for: a project folder (absent) or a sidebar section. */
  group?: 'folder' | 'section'
  /** The chat being replayed. */
  sessionId?: string
  /** Where "back" from a replay returns to. */
  from: 'chats' | 'history'
  /** What the history tab draws: the folder map, or activity over time. */
  historyLook?: 'map' | 'activity'
}

/**
 * The playhead of a single-chat replay, in compressed milliseconds.
 *
 * The picture plays by itself, so a playing playhead is not stored tick by
 * tick: `t` is where it stood at `startedAt`, and where it stands now follows
 * from the clock.
 */
export type Playback = {
  sessionId?: string
  t: number
  /** The replay's whole length, idle gaps squeezed. */
  duration: number
  isPlaying: boolean
  speed: number
  /** Wall-clock ms at which play began from `t`. */
  startedAt: number
  /** The chats this one started play in the same picture. */
  isFamily: boolean
}

/** The playhead of the all-history replay, in days from the first chat (fractions count). */
export type HistoryPlayback = {
  day: number
  days: number
  isPlaying: boolean
  speed: number
  /** Wall-clock ms at which play began from `day`. */
  startedAt: number
}

export type IndexStatus = {
  state: 'unknown' | 'queued' | 'running' | 'ready' | 'failed'
  /** When the index on disk was written. */
  generatedAt?: number
  sessions?: number
  note?: string
}

declare module 'claude-code' {
  interface PluginState {
    'swarm-visualizer': {
      agents: Shaped<SwarmAgent[]>
      /** A workflow's agents, which `$.agent.list()` leaves out. */
      workflowAgents: Shaped<SwarmAgent[]>
      activity: Shaped<Record<string, Activity>>
      feed: Shaped<FeedItem[]>
      /** Where this session's tool calls went, by place name. */
      places: Shaped<Record<string, PlaceTally>>
      /** Wall clock the pane last drew by: ages and run times read it. */
      now: Shaped<number>
      view: Shaped<View>
      playback: Shaped<Playback>
      history: Shaped<HistoryPlayback>
      index: Shaped<IndexStatus>
      /** True once the pane has opened by itself this session. */
      hasAutoOpened: Shaped<boolean>
      /** Finished agents the person cleared from the live list. */
      cleared: Shaped<string[]>
      /** What came into this chat and went out of it, oldest first. */
      io: Shaped<FlowEntry[]>
    }
  }
}
