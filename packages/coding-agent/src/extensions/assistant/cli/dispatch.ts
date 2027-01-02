import { makeOutput } from "../../cli.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import {
	runActCommand,
	runAnswerCommand,
	runApprovalRulesCommand,
	runApproveCommand,
	runAutoCommand,
	runBeatCommand,
	runDismissCommand,
	runLogsCommand,
	runNoteCommand,
	runNotifyCommand,
	runRejectCommand,
	runRetryCommand,
	runStopCommand,
	runVerifyCommand,
	runVerifyDecisionCommand,
} from "./automation.ts";
import { runBriefCommand } from "./brief.ts";
import { runChaseCommand } from "./chase.ts";
import { runChatCommand } from "./chat.ts";
import {
	runAgentsCommand,
	runIdentityCommand,
	runModelsCommand,
	runPauseCommand,
	runPrefsCommand,
	runResumeCommand,
	runSettingsCommand,
	runStatusCommand,
} from "./config.ts";
import { runDaemonCommand } from "./daemon.ts";
import {
	runContractCommand,
	runDoctorReportCommand,
	runReviewCommand,
	runRunsCommand,
	runStatsCommand,
	runTraceCommand,
	runUsageCommand,
} from "./diagnostics.ts";
import { runFollowupCommand } from "./followup.ts";
import { HELP_HINT } from "./help.ts";
import {
	runAckCommand,
	runActivityCommand,
	runDeleteCommand,
	runFlowCommand,
	runInboxCommand,
	runSkipCommand,
	runSuppressCommand,
} from "./inbox.ts";
import { runMailCommand } from "./mail.ts";
import { runMaintenanceCommand } from "./maintenance.ts";
import { runMomentCommand } from "./moment.ts";
import { runProfileCommand } from "./profile.ts";
import { runPortraitCommand, runSelfCommand } from "./self.ts";
import { runSupportMcpCommand } from "./support-mcp.ts";
import { runTickCommand } from "./tick.ts";
import { runWebCommand } from "./web.ts";

export async function dispatch(
	command: string,
	rest: string[],
	service: AssistantService,
	log: (line: string) => void,
	json: boolean,
): Promise<number> {
	const out = makeOutput(log, json);
	switch (command) {
		case "tick":
			return runTickCommand(rest, service, out);
		case "daemon":
			return runDaemonCommand(rest, service, out);
		case "maintenance":
			return runMaintenanceCommand(rest, service, out);
		case "mail":
			return runMailCommand(rest, service, out);
		case "chat":
			return runChatCommand(rest, service, out);
		case "inbox":
			return runInboxCommand(rest, service, out);
		case "flow":
			return runFlowCommand(rest, service, out);
		case "activity":
			return runActivityCommand(rest, service, out);
		case "ack":
			return runAckCommand(rest, service, out);
		case "skip":
			return runSkipCommand(rest, service, out);
		case "act":
			return runActCommand(rest, service, out);
		case "approve":
			return runApproveCommand(rest, service, out);
		case "approval-rules":
			return runApprovalRulesCommand(rest, service, out);
		case "reject":
			return runRejectCommand(rest, service, out);
		case "retry":
			return runRetryCommand(rest, service, out);
		case "stop":
			return runStopCommand(rest, service, out);
		case "dismiss":
			return runDismissCommand(rest, service, out);
		case "suppress":
			return runSuppressCommand(rest, service, out);
		case "delete":
			return runDeleteCommand(rest, service, out);
		case "auto":
			return runAutoCommand(rest, service, out);
		case "notify":
			return runNotifyCommand(rest, service, out);
		case "note":
			return runNoteCommand(rest, service, out);
		case "verify":
			return runVerifyCommand(rest, service, out);
		case "verify-decision":
			return runVerifyDecisionCommand(rest, service, out);
		case "logs":
			return runLogsCommand(rest, service, out);
		case "answer":
			return runAnswerCommand(rest, service, out);
		case "beat":
			return runBeatCommand(rest, service, out);
		case "status":
			return runStatusCommand(rest, service, out);
		case "pause":
			return runPauseCommand(rest, service, out);
		case "resume":
			return runResumeCommand(rest, service, out);
		case "runs":
			return runRunsCommand(rest, service, out);
		case "trace":
			return runTraceCommand(rest, service, out);
		case "contract":
			return runContractCommand(rest, service, out);
		case "doctor":
			return runDoctorReportCommand(rest, service, out);
		case "stats":
			return runStatsCommand(rest, service, out);
		case "usage":
			return runUsageCommand(rest, service, out);
		case "review":
			return runReviewCommand(rest, service, out);
		case "agents":
			return runAgentsCommand(rest, service, out);
		case "settings":
			return runSettingsCommand(rest, service, out);
		case "prefs":
			return runPrefsCommand(rest, service, out);
		case "identity":
			return runIdentityCommand(rest, service, out);
		case "models":
			return runModelsCommand(rest, service, out);
		case "portrait":
			return runPortraitCommand(rest, service, out);
		case "moment":
			return runMomentCommand(rest, service, out);
		case "self":
			return runSelfCommand(rest, service, out);
		case "profile":
			return runProfileCommand(rest, service, out);
		case "support-mcp":
			return runSupportMcpCommand(rest, service, out);
		case "web":
			return runWebCommand(rest, service, out);
		case "followup":
			return runFollowupCommand(rest, service, out);
		case "brief":
			return runBriefCommand(rest, service, out);
		case "chase":
			return runChaseCommand(rest, service, out);
		default:
			throw new AssistantError(`unknown assistant command "${command}"\n${HELP_HINT}`);
	}
}
