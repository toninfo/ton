/** Heuristics that decide whether a chat turn is a correction or a substantial conversation. */

export const FEEDBACK_RE =
	/啥好了|什么好了|不合理|不对(?:啊|吧|呀|。|！|!|$)|别老|不要这样|怎么又|又错|没收到|不是这样|重新(?:查|看|做)|你(?:弄|搞)错|确认啊|^\s*[?？]+\s*$|为什么.*(?:没|不)/;
export const MEANINGFUL_RE =
	/记住|以后|下次|约定|答应|别忘了|我们|一起|喜欢|不喜欢|希望|担心|难受|生气|谢谢|对不起|其实|我觉得|我想|回忆|上次/;

export function detectUserFeedback(text: string): boolean {
	return FEEDBACK_RE.test(text.trim());
}

/** Whether a normal (non-correction) exchange is substantial enough for a lightweight relationship review. */
export function detectMeaningfulConversation(userText: string, replyText = ""): boolean {
	const clean = userText.trim();
	if (clean.length < 8) return false;
	const taskLike = /^(?:帮我|请你|请|查一下|看看|修复|改一下|运行|执行|部署|发|整理|总结|继续|处理)/.test(clean);
	if (clean.length >= 32 && !taskLike) return true;
	if (MEANINGFUL_RE.test(clean)) return true;
	return replyText.trim().length >= 120 && clean.length >= 16 && !taskLike;
}
