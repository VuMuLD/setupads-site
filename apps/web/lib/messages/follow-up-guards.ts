/**
 * Va vong lap 551 (09/12/2026): follow-up chi ghi buoc da cham soc SAU
 * KHI gui thanh cong — gui loi 551 thi khong ghi, nen may quet 10 phut
 * thu lai cung buoc mai (07/12: 292 lan tren 5 hoi thoai chet).
 * Module nay co tinh khong import gi de sim/test duoc truc tiep.
 */

interface FacebookErrorLike {
  name?: string;
  message?: string;
  fbError?: { code?: number; error_subcode?: number; message?: string };
}

/** Loi 551 = nguoi nhan khong lien lac duoc (chan/xoa/tai khoan chet).
 * Dang thuc te trong log: "(#551) Nguoi nay hien khong co mat." kem
 * error_subcode 1545041. Chi loi nay moi duoc ghi buoc + dung thu lai —
 * loi tam thoi (429, loi mang) van thu lai nhu cu. */
export function isRecipientUnreachableError(err: unknown): boolean {
  const e = err as FacebookErrorLike | null | undefined;
  if (!e || e.name !== "FacebookAPIError") return false;
  if (e.fbError?.code !== 551) return false;
  const subcode = e.fbError?.error_subcode;
  if (subcode !== undefined) return subcode === 1545041;
  const msg = (e.message || "").toLowerCase();
  return (
    msg.includes("isn't available") ||
    msg.includes("not available") ||
    msg.includes("không có mặt")
  );
}

/** Buoc truoc da ghi nhung khong co tin shop nao duoc gui sau do
 * (gui loi 551): tin shop cuoi van la tin cu, cu hon thoi diem ghi
 * buoc > 5 phut. Tin gui thanh cong thi tin cuoi sat thoi diem ghi
 * buoc (vai giay), nen truong hop nay chi xay ra khi buoc truoc
 * khong gui duoc tin. */
export function prevNudgeProducedNoMessage(
  lastSentAtMs: number,
  prevNudgedAtMs: number
): boolean {
  return lastSentAtMs < prevNudgedAtMs - 5 * 60 * 1000;
}
