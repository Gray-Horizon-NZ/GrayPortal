"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createDeal, changeDealStage, changeDealPipeline, softDeleteDeal, updateDeal, type DealInputT } from "@/lib/dal/deals";
import { updateCompany } from "@/lib/dal/companies";
import { logActivity } from "@/lib/dal/activities";
import { sendEmail } from "@/lib/dal/emails";
import { createTask } from "@/lib/dal/tasks";
import type { PipelineKey, Stage } from "@/config/pipeline";

const pipelineField = (formData: FormData): PipelineKey | undefined => {
  const v = String(formData.get("pipeline") ?? "");
  return v === "software" || v === "services" ? v : undefined;
};

export async function changePipelineAction(dealId: string, pipeline: PipelineKey) {
  await changeDealPipeline(dealId, pipeline);
  revalidatePath(`/deals/${dealId}`);
  revalidatePath("/pipeline");
}

export async function createDealAction(companyId: string, formData: FormData) {
  const input: DealInputT = {
    companyId,
    nextAction: String(formData.get("nextAction") ?? ""),
    nextActionDate: String(formData.get("nextActionDate") ?? ""),
    valueNzd: String(formData.get("valueNzd") ?? "") || undefined,
    packageTier: String(formData.get("packageTier") ?? "") || undefined,
    source: String(formData.get("source") ?? "") || undefined,
    pipeline: pipelineField(formData),
  };
  const deal = await createDeal(input);
  revalidatePath(`/companies/${companyId}`);
  revalidatePath("/pipeline");
  redirect(`/deals/${deal.id}`);
}

export async function deleteDealAction(dealId: string, companyId?: string) {
  await softDeleteDeal(dealId);
  if (companyId) revalidatePath(`/companies/${companyId}`);
  revalidatePath("/pipeline");
  redirect("/pipeline");
}

export async function changeStageAction(dealId: string, formData: FormData) {
  const stage = String(formData.get("stage")) as Stage;
  const closeReason = String(formData.get("closeReason") ?? "") || undefined;
  await changeDealStage(dealId, stage, closeReason);
  revalidatePath(`/deals/${dealId}`);
  revalidatePath("/pipeline");
}

/** Edit a deal's next action and date, and its company's name (the deal page's Edit button). */
export async function updateDealDetailsAction(dealId: string, companyId: string | null, formData: FormData) {
  const nextAction = String(formData.get("nextAction") ?? "").trim();
  const nextActionDate = String(formData.get("nextActionDate") ?? "").trim();
  const name = String(formData.get("companyName") ?? "").trim();
  if (nextAction && nextActionDate) await updateDeal(dealId, { nextAction, nextActionDate });
  if (companyId && name) await updateCompany(companyId, { name });
  revalidatePath(`/deals/${dealId}`);
  revalidatePath("/pipeline");
}

export async function logDealActivityAction(dealId: string, formData: FormData) {
  await logActivity({
    dealId,
    type: formData.get("type") as "call" | "email" | "meeting" | "note",
    body: String(formData.get("body") ?? "") || undefined,
    outcome: String(formData.get("outcome") ?? "") || undefined,
  });
  revalidatePath(`/deals/${dealId}`);
}

/** First manual write path for a deal-linked task — every prior one came from an automated deal-stage rule. */
export async function createDealTaskAction(dealId: string, formData: FormData) {
  const title = String(formData.get("title") ?? "").trim();
  if (!title) return;
  await createTask({ dealId, title });
  revalidatePath(`/deals/${dealId}`);
  revalidatePath("/");
  revalidatePath("/tasks");
  revalidatePath("/calendar");
}

export async function sendDealEmailAction(dealId: string, formData: FormData) {
  const subject = String(formData.get("subject") ?? "");
  const body = String(formData.get("body") ?? "");
  try {
    await sendEmail({ dealId, subject, body });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Send failed";
    redirect(`/deals/${dealId}?emailError=${encodeURIComponent(message)}`);
  }
  revalidatePath(`/deals/${dealId}`);
  redirect(`/deals/${dealId}?emailSent=1`);
}
