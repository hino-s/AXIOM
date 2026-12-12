import type {
  LinearTeamConfig,
  MonitorConfig,
  SlackCommandConfig,
  StatusHookConfig,
} from "axiom-config";

export interface ResolvedLinearTeamConfig extends LinearTeamConfig {
  statuses: string[];
}

export interface ServiceDefinition {
  name: string;
  url: string;
  linearTeam: string;
  statusHooks?: StatusHookConfig[];
  pullRequestMonitors?: MonitorConfig[];
  slackCommands?: SlackCommandConfig[];
  activeStates?: string[];
  terminalStates?: string[];
}
