import { SubmissionRecord, DraftExam, Question, ExamConfig, QuestionType } from '../types';
import { formatExamDateTime, formatExamDuration } from './dateUtils';
import { parseScoreStringDetailed } from './scoreStringUtils';
import {
  extractCleanIp,
  formatBlockedIpString,
  hasBlockMarker,
  isStatusBlockedMarker,
  hasUnblockKeyword,
  extractBlockedIpsFromSubmissions,
  countIpSubmissionsFromList,
} from './ipViolationService';
import { isDateWithinExamPeriod } from './examDateService';

const DRAFT_STORAGE_KEY = 'kiem_tra_thuong_xuyen_draft';
const UNSYNCED_STORAGE_KEY = 'kiem_tra_thuong_xuyen_unsynced';
const SUBMISSION_HISTORY_KEY = 'kiem_tra_thuong_xuyen_history';

// 0. Chuẩn hóa đường dẫn hoặc ID Google Apps Script Web App
export function normalizeAppsScriptUrl(input: string | undefined): string {
  if (!input || !input.trim()) return '';
  const trimmed = input.trim();
  // Nếu người dùng nhập ID deployment (ví dụ: AKfycbz9zQcN...)
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return `https://script.google.com/macros/s/${trimmed}/exec`;
  }
  // Nếu người dùng nhập link web app nhưng thiếu /exec ở cuối
  if (trimmed.includes('script.google.com/macros/s/') && !trimmed.endsWith('/exec')) {
    return `${trimmed.replace(/\/+$/, '')}/exec`;
  }
  return trimmed;
}

// 1. Quản lý bản lưu nháp bài làm (Draft Exam)
export function saveDraftExam(draft: DraftExam): void {
  try {
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch (e) {
    console.error('Error saving draft exam:', e);
  }
}

export function loadDraftExam(): DraftExam | null {
  try {
    const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    console.error('Error loading draft exam:', e);
    return null;
  }
}

export function clearDraftExam(): void {
  try {
    localStorage.removeItem(DRAFT_STORAGE_KEY);
  } catch (e) {
    console.error('Error clearing draft exam:', e);
  }
}

// 2. Lịch sử bài làm cá nhân
export function saveSubmissionHistory(record: SubmissionRecord): void {
  try {
    const existing = getSubmissionHistory();
    existing.unshift(record);
    localStorage.setItem(SUBMISSION_HISTORY_KEY, JSON.stringify(existing.slice(0, 50)));
  } catch (e) {
    console.error('Error saving history:', e);
  }
}

export function clearSubmissionHistory(): void {
  try {
    localStorage.removeItem(SUBMISSION_HISTORY_KEY);
  } catch (e) {
    console.error('Error clearing history:', e);
  }
}

/**
 * Xóa sạch toàn bộ dữ liệu bài thi (examdata) trên thiết bị:
 * - Lịch sử nộp bài (submission history)
 * - Bài làm nháp (draft exam)
 * - Hàng đợi chưa đồng bộ (unsynced submissions)
 * - Bộ nhớ tạm câu hỏi (questions cache)
 */
export function clearAllExamData(): void {
  try {
    localStorage.removeItem(DRAFT_STORAGE_KEY);
    localStorage.removeItem(SUBMISSION_HISTORY_KEY);
    localStorage.removeItem(UNSYNCED_STORAGE_KEY);
    localStorage.removeItem('kiem_tra_thuong_xuyen_questions');
    localStorage.removeItem('kiem_tra_thuong_xuyen_draft');
    localStorage.removeItem('exam_student_client_ip');
  } catch (e) {
    console.error('Error clearing all exam data:', e);
  }
}

/**
 * Chuyển đổi chuỗi ngày giờ làm bài ("20:58 30/09/2026" hoặc ISO) sang timestamp mili-giây
 */
export function parseSubmissionDateTime(dateStr?: string): number {
  if (!dateStr || typeof dateStr !== 'string') return 0;
  const s = dateStr.trim();
  if ((s.includes('/') || s.includes('-')) && s.includes(':')) {
    const parts = s.split(/\s+/);
    if (parts.length >= 2) {
      const timePart = parts.find((p) => p.includes(':')) || '';
      const datePart = parts.find((p) => p.includes('/') || p.includes('-')) || '';
      if (timePart && datePart) {
        const timeNums = timePart.split(':').map(Number);
        const [h, m, sec] = timeNums;
        const delim = datePart.includes('/') ? '/' : '-';
        const dateNums = datePart.split(delim).map(Number);
        // Kiểm tra xem năm ở đầu (YYYY-MM-DD) hay ở cuối (DD/MM/YYYY)
        let d = 0;
        let mo = 0;
        let y = 0;
        if (dateNums[0] > 1000) {
          [y, mo, d] = dateNums;
        } else {
          [d, mo, y] = dateNums;
        }
        if (y && mo && d) {
          const dt = new Date(y, mo - 1, d, h || 0, m || 0, sec || 0);
          if (!isNaN(dt.getTime())) {
            return dt.getTime();
          }
        }
      }
    }
  }
  const parsed = Date.parse(s);
  return isNaN(parsed) ? 0 : parsed;
}

/**
 * Thuật toán so sánh thứ tự bài nộp: MỚI NHẤT đứng trước, CŨ NHẤT đứng sau
 * Ưu tiên STT từ Google Sheet (dòng nộp sau có STT lớn hơn) để tránh sai lệch khi đồng hồ thiết bị của HS chạy sai
 */
export function compareSubmissionsNewestFirst(a: SubmissionRecord, b: SubmissionRecord): number {
  // 1. Căn cứ chuẩn xác nhất: Số thứ tự (STT) tự tăng trên Google Sheet data2
  // Dòng ghi sau luôn có STT lớn hơn -> nộp sau -> đưa lên đầu bảng
  const sttA = Number(a.stt) || 0;
  const sttB = Number(b.stt) || 0;
  if (sttA > 0 && sttB > 0 && sttA !== sttB) {
    return sttB - sttA;
  }

  // 2. Nếu không có STT hoặc STT bằng nhau thì so sánh theo thời gian
  const tsA = a.timestamp || 0;
  const tsB = b.timestamp || 0;
  const endA = parseSubmissionDateTime(a.endTime);
  const endB = parseSubmissionDateTime(b.endTime);
  const startA = parseSubmissionDateTime(a.startTime);
  const startB = parseSubmissionDateTime(b.startTime);

  const bestTimeA = Math.max(tsA, endA, startA);
  const bestTimeB = Math.max(tsB, endB, startB);

  if (bestTimeA !== bestTimeB && bestTimeA > 0 && bestTimeB > 0) {
    return bestTimeB - bestTimeA; // Mới nhất lên trước
  }

  return sttB - sttA;
}

export function syncSubmissionsFromSheetToHistory(sheetRecords: SubmissionRecord[]): SubmissionRecord[] {
  try {
    const list = Array.isArray(sheetRecords) ? [...sheetRecords] : [];
    // Giữ nguyên toàn bộ các bài nộp từ datasheet 2 (không lọc bỏ các lần nộp lại của cùng 1 học sinh)
    // để thuật toán kiểm tra IP có đầy đủ dữ liệu phát hiện các lần làm lại trên cùng 1 IP
    const seen = new Set<string>();
    const fullList: SubmissionRecord[] = [];
    for (const item of list) {
      // Chỉ loại bỏ nếu trùng khớp 100% dòng dữ liệu (cùng STT, tên, lớp, giờ nộp, điểm)
      const uniqueRowKey = `${item.stt || ''}_${String(item.studentName || '').toLowerCase().trim()}_${String(item.className || '').toLowerCase().trim()}_${item.endTime || ''}_${item.startTime || ''}_${item.totalScore}`;
      if (!seen.has(uniqueRowKey)) {
        seen.add(uniqueRowKey);
        fullList.push(item);
      }
    }

    // Sắp xếp bài nộp: MỚI NHẤT -> CŨ NHẤT
    fullList.sort(compareSubmissionsNewestFirst);

    localStorage.setItem(SUBMISSION_HISTORY_KEY, JSON.stringify(fullList.slice(0, 1000)));
    return fullList;
  } catch (e) {
    console.error('Error syncing submissions from sheet to history:', e);
    return sheetRecords || [];
  }
}

export function deleteSubmissionFromHistory(studentName: string, className?: string, endTime?: string): SubmissionRecord[] {
  try {
    const existing = getSubmissionHistory();
    const targetName = String(studentName || '').toLowerCase().trim();
    const targetClass = String(className || '').toLowerCase().trim();

    const updated = existing.filter((item) => {
      const matchName = String(item.studentName || '').toLowerCase().trim() === targetName;
      const matchClass = !className || String(item.className || '').toLowerCase().trim() === targetClass;
      const matchTime = !endTime || item.endTime === endTime;
      return !(matchName && matchClass && matchTime);
    });
    localStorage.setItem(SUBMISSION_HISTORY_KEY, JSON.stringify(updated));
    return updated;
  } catch (e) {
    console.error('Error deleting submission from history:', e);
    return getSubmissionHistory();
  }
}

/**
 * Xóa sạch lịch sử làm bài (JSON) và lượt đếm của một địa chỉ IP
 * Dùng khi học sinh vi phạm bị chặn hoặc khi mở chặn để học sinh có thể tiếp tục làm lại
 */
export function clearIpHistoryAndDeviceEntries(targetIp: string | null | undefined): SubmissionRecord[] {
  if (!targetIp) return getSubmissionHistory();
  const clean = extractCleanIp(targetIp);
  if (!clean) return getSubmissionHistory();

  try {
    // 1. Xóa các bản ghi nộp bài của IP này trong lịch sử máy (SUBMISSION_HISTORY_KEY)
    const existing = getSubmissionHistory();
    const updated = existing.filter((item) => {
      const itemClean = extractCleanIp(item.ipAddress);
      return itemClean !== clean;
    });
    localStorage.setItem(SUBMISSION_HISTORY_KEY, JSON.stringify(updated));

    // 2. Xóa bộ đếm lượt vào thi theo kỳ kiểm tra (kiem_tra_thuong_xuyen_ip_entries_by_period)
    const periodRaw = localStorage.getItem('kiem_tra_thuong_xuyen_ip_entries_by_period');
    if (periodRaw) {
      try {
        const periodData = JSON.parse(periodRaw);
        if (periodData && typeof periodData === 'object') {
          for (const key of Object.keys(periodData)) {
            if (periodData[key] && typeof periodData[key] === 'object' && periodData[key][clean] !== undefined) {
              delete periodData[key][clean];
            }
          }
          localStorage.setItem('kiem_tra_thuong_xuyen_ip_entries_by_period', JSON.stringify(periodData));
        }
      } catch {}
    }

    // 3. Xóa bộ đếm flat cũ (kiem_tra_thuong_xuyen_ip_entries)
    const flatRaw = localStorage.getItem('kiem_tra_thuong_xuyen_ip_entries');
    if (flatRaw) {
      try {
        const flatData = JSON.parse(flatRaw);
        if (flatData && typeof flatData === 'object' && flatData[clean] !== undefined) {
          delete flatData[clean];
          localStorage.setItem('kiem_tra_thuong_xuyen_ip_entries', JSON.stringify(flatData));
        }
      } catch {}
    }

    return updated;
  } catch (err) {
    console.error('Lỗi khi xóa lịch sử và bộ đếm IP:', err);
    return getSubmissionHistory();
  }
}

/**
 * Cập nhật một bản ghi nộp bài trong lịch sử lưu trữ (dùng khi giáo viên chấm lại câu tự luận)
 * Thay thế trực tiếp ô điểm của học sinh mà KHÔNG tạo thêm tên học sinh
 */
export function updateSubmissionInHistory(updatedRecord: SubmissionRecord): SubmissionRecord[] {
  try {
    const existing = getSubmissionHistory();
    const updatedName = String(updatedRecord.studentName || '').toLowerCase().trim();
    const updatedClass = String(updatedRecord.className || '').toLowerCase().trim();
    const updatedEndTime = String(updatedRecord.endTime || '').trim();
    const updatedStartTime = String(updatedRecord.startTime || '').trim();
    const updatedSTT = updatedRecord.stt !== undefined && updatedRecord.stt !== null && Number(updatedRecord.stt) > 0 ? Number(updatedRecord.stt) : undefined;
    const updatedTimestamp = updatedRecord.timestamp;

    // 1. Tìm vị trí chính xác của LẦN NỘP BÀI NÀY:
    // Khi học sinh làm 2 lần trở lên, phải phân biệt theo STT hoặc endTime hoặc timestamp
    let foundIndex = existing.findIndex((item) => {
      const matchName = String(item.studentName || '').toLowerCase().trim() === updatedName;
      const matchClass = !updatedClass || String(item.className || '').toLowerCase().trim() === updatedClass;
      if (!matchName || !matchClass) return false;

      // Ưu tiên 1.1: Khớp STT
      if (updatedSTT !== undefined && item.stt !== undefined && Number(item.stt) === updatedSTT) {
        return true;
      }
      // Ưu tiên 1.2: Khớp endTime
      if (updatedEndTime && item.endTime && item.endTime.trim() === updatedEndTime) {
        return true;
      }
      // Ưu tiên 1.3: Khớp timestamp
      if (updatedTimestamp && item.timestamp && item.timestamp === updatedTimestamp) {
        return true;
      }
      // Ưu tiên 1.4: Khớp startTime
      if (updatedStartTime && item.startTime && item.startTime.trim() === updatedStartTime) {
        return true;
      }
      return false;
    });

    // 2. Dự phòng: Nếu không khớp chính xác lần nộp qua thời gian/STT, mới tìm theo Tên + Lớp
    if (foundIndex === -1) {
      foundIndex = existing.findIndex((item) => {
        const matchName = String(item.studentName || '').toLowerCase().trim() === updatedName;
        const matchClass = !updatedClass || String(item.className || '').toLowerCase().trim() === updatedClass;
        return matchName && matchClass;
      });
    }

    if (foundIndex !== -1) {
      const targetItem = existing[foundIndex];
      // Cập nhật đúng bản ghi lần nộp bài này
      existing[foundIndex] = {
        ...targetItem,
        ...updatedRecord,
        stt: targetItem.stt ?? updatedRecord.stt,
        totalScore: updatedRecord.totalScore,
        scoreString: updatedRecord.scoreString,
        questionResults: updatedRecord.questionResults,
      };

      // Giữ nguyên toàn bộ các lần làm bài khác của học sinh đó (không xóa lần làm khác)
      localStorage.setItem(SUBMISSION_HISTORY_KEY, JSON.stringify(existing));
      return existing;
    } else {
      existing.unshift(updatedRecord);
      localStorage.setItem(SUBMISSION_HISTORY_KEY, JSON.stringify(existing));
      return existing;
    }
  } catch (e) {
    console.error('Error updating submission in history:', e);
    return getSubmissionHistory();
  }
}

export function getSubmissionHistory(): SubmissionRecord[] {
  try {
    const raw = localStorage.getItem(SUBMISSION_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => ({
      ...item,
      studentName: String(item.studentName ?? 'Học sinh'),
      className: String(item.className ?? ''),
    }));
  } catch {
    return [];
  }
}

// 3. Hàng đợi đồng bộ khi ngoại tuyến (Offline Sync Queue)
export function queueUnsyncedSubmission(record: SubmissionRecord): void {
  try {
    const queue = getUnsyncedSubmissions();
    queue.push(record);
    localStorage.setItem(UNSYNCED_STORAGE_KEY, JSON.stringify(queue));
  } catch (e) {
    console.error('Error queueing unsynced submission:', e);
  }
}

export function getUnsyncedSubmissions(): SubmissionRecord[] {
  try {
    const raw = localStorage.getItem(UNSYNCED_STORAGE_KEY);
    if (!raw) return [];
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

export function removeUnsyncedSubmission(timestamp: number): void {
  try {
    const queue = getUnsyncedSubmissions().filter(item => item.timestamp !== timestamp);
    localStorage.setItem(UNSYNCED_STORAGE_KEY, JSON.stringify(queue));
  } catch (e) {
    console.error('Error removing unsynced submission:', e);
  }
}

export interface SendSubmissionOptions {
  isUpdate?: boolean;
  targetOrderNumber?: number;
  questionScore?: number;
  isCorrect?: boolean;
}

// 4. Gửi kết quả lên Google Sheets (data2)
export async function sendSubmissionToData2(
  data2Url: string,
  record: SubmissionRecord,
  options?: SendSubmissionOptions
): Promise<{ success: boolean; message: string }> {
  const normalizedUrl = normalizeAppsScriptUrl(data2Url);
  if (!normalizedUrl) {
    return {
      success: true,
      message: 'Đã lưu kết quả thành công vào bộ nhớ hệ thống (Chưa cấu hình Link Google Sheets data2).',
    };
  }

  const isUpdate = options?.isUpdate === true;

  // Lập bản đồ điểm từng câu để gửi sang datasheet
  const questionScores: Record<string, number> = {};
  if (record.questionResults && Array.isArray(record.questionResults) && record.questionResults.length > 0) {
    record.questionResults.forEach((q) => {
      questionScores[String(q.orderNumber)] = q.earnedPoints;
    });
  } else if (record.scoreString) {
    const { scoreMap } = parseScoreStringDetailed(record.scoreString);
    scoreMap.forEach((pts, orderNum) => {
      questionScores[String(orderNum)] = pts;
    });
  }
  if (options?.targetOrderNumber !== undefined && options.questionScore !== undefined) {
    questionScores[String(options.targetOrderNumber)] = options.questionScore;
  }

  // TÍNH LẠI TỔNG SỐ ĐIỂM TỪ BÀI LÀM CỦA HỌC SINH (Tổng điểm các câu)
  let calculatedTotalScore = record.totalScore ?? 0;
  const scoreKeys = Object.keys(questionScores);
  if (scoreKeys.length > 0) {
    const sumPoints = scoreKeys.reduce((acc, k) => acc + (Number(questionScores[k]) || 0), 0);
    calculatedTotalScore = Math.round(sumPoints * 100) / 100;
  }

  // Xây dựng URL kèm tham số truy vấn: Đảm bảo dù Google Apps Script đọc e.parameter hay e.postData đều nhận diện chuẩn lệnh sửa điểm
  let targetUrl = normalizedUrl;
  try {
    const urlObj = new URL(normalizedUrl);
    if (isUpdate) {
      urlObj.searchParams.set('action', 'update');
      urlObj.searchParams.set('isUpdate', 'true');
      urlObj.searchParams.set('studentName', record.studentName || '');
      urlObj.searchParams.set('className', record.className || '');
      urlObj.searchParams.set('totalScore', String(calculatedTotalScore));
      urlObj.searchParams.set('scoreString', record.scoreString || '');
      if (record.stt) {
        urlObj.searchParams.set('stt', String(record.stt));
      }
      if (record.endTime) {
        urlObj.searchParams.set('endTime', record.endTime);
      }
      if (record.startTime) {
        urlObj.searchParams.set('startTime', record.startTime);
      }
      if (options?.targetOrderNumber !== undefined) {
        urlObj.searchParams.set('targetOrderNumber', String(options.targetOrderNumber));
        urlObj.searchParams.set('questionScore', String(options.questionScore ?? 0));
        urlObj.searchParams.set('isCorrect', String(options.isCorrect ?? false));
      }
    } else {
      urlObj.searchParams.set('action', 'submit');
      urlObj.searchParams.set('isUpdate', 'false');
    }
    targetUrl = urlObj.toString();
  } catch {
    targetUrl = normalizedUrl;
  }

  const payload = {
    action: isUpdate ? 'update' : 'submit',
    isUpdate: isUpdate,
    stt: isUpdate ? record.stt : undefined, // Bài nộp mới không gửi STT cục bộ của máy học sinh để tránh trùng với dòng cũ
    studentName: record.studentName,
    className: record.className,
    totalScore: calculatedTotalScore,
    scoreString: record.scoreString,
    startTime: record.startTime,
    endTime: record.endTime,
    totalDuration: record.totalDuration,
    timestamp: record.timestamp,
    targetOrderNumber: options?.targetOrderNumber,
    questionScore: options?.questionScore,
    isCorrect: options?.isCorrect,
    questionScores: questionScores,
    ip: record.ipAddress || '',
    ipAddress: record.ipAddress || '',
    ipHocSinh: record.ipAddress || '',
    clientIp: record.ipAddress || '',
    col9: record.ipAddress || '',
    ipThueBao: record.ipAddress || '',
    status: record.status || (record.isBlocked ? 'Chặn' : '') || '',
    isBlocked: record.isBlocked === true,
  };

  try {
    // Gửi bằng mode 'no-cors' với Content-Type text/plain để tránh browser chặn redirect 302 của Apps Script
    await fetch(targetUrl, {
      method: 'POST',
      mode: 'no-cors',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify(payload),
    });

    return {
      success: true,
      message: isUpdate ? 'Đã lưu thay thế điểm số học sinh thành công!' : 'Đã gửi điểm cho giáo viên',
    };
  } catch (error) {
    console.warn('Lỗi khi gửi kết quả lên Google Sheet data2:', error);
    // CHỈ đưa vào hàng đợi ngoại tuyến nếu là bài nộp mới. TUYỆT ĐỐI không đưa lệnh sửa điểm (isUpdate) vào hàng đợi để tránh bị gửi lại thành bài nộp mới!
    if (!isUpdate) {
      queueUnsyncedSubmission(record);
    }
    return {
      success: false,
      message: isUpdate
        ? 'Không thể kết nối đến Google Sheets. Điểm đã được lưu trên máy của bạn!'
        : 'Mất kết nối mạng. Đã lưu vào hàng đợi ngoại tuyến và sẽ tự động đồng bộ khi có mạng lại!',
    };
  }
}

/**
 * 4.5. Gửi cập nhật trạng thái Chặn / Mở chặn IP lên Google Sheets data2
 * Ghi trạng thái "Chặn" sang Cột J (Trạng thái) và giữ sạch IP thuần ở Cột I
 */
export async function sendIpBlockUpdateToSheet(
  data2Url: string | undefined,
  targetIp: string,
  isBlocked: boolean
): Promise<{ success: boolean; message: string }> {
  const normalizedUrl = normalizeAppsScriptUrl(data2Url);
  if (!normalizedUrl || !targetIp) {
    return { success: false, message: 'Chưa có cấu hình URL Google Sheets data2 hoặc địa chỉ IP!' };
  }

  const clean = extractCleanIp(targetIp);
  if (!clean) {
    return { success: false, message: 'Địa chỉ IP không hợp lệ!' };
  }

  const statusVal = isBlocked ? 'Chặn' : '';

  const payload = {
    action: 'updateIpBlock',
    targetIp: clean,
    cleanIp: clean,
    formattedIp: clean,
    isBlocked: isBlocked,
    status: statusVal,
    preventNewRow: true, // Bảo vệ: Tuyệt đối không cho phép tạo dòng học sinh mới
    isUpdate: true,      // Tương thích ngược: Đảm bảo script cũ không rơi vào nhánh tạo học sinh mới
    studentName: '',     // Không truyền tên học sinh
  };

  try {
    let targetUrl = normalizedUrl;
    try {
      const u = new URL(normalizedUrl);
      u.searchParams.set('action', 'updateIpBlock');
      u.searchParams.set('targetIp', clean);
      u.searchParams.set('isBlocked', String(isBlocked));
      u.searchParams.set('status', statusVal);
      u.searchParams.set('preventNewRow', 'true');
      u.searchParams.set('isUpdate', 'true');
      targetUrl = u.toString();
    } catch {}

    await fetch(targetUrl, {
      method: 'POST',
      mode: 'no-cors',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify(payload),
    });

    return {
      success: true,
      message: isBlocked
        ? `Đã ghi trạng thái "Chặn" cho IP ${clean} trên Google Sheets data2!`
        : `Đã mở chặn cho IP ${clean} trên Google Sheets data2!`,
    };
  } catch (err) {
    console.warn('Lỗi khi gửi cập nhật chặn IP lên Google Sheets data2:', err);
    return {
      success: false,
      message: 'Không thể kết nối đến Google Sheets data2.',
    };
  }
}

// 5. Tải nội dung câu hỏi và cấu hình từ Google Sheets data1
export async function fetchQuestionsFromData1(data1Url: string): Promise<{
  config?: Partial<ExamConfig>;
  questions?: Question[];
} | null> {
  const normalizedUrl = normalizeAppsScriptUrl(data1Url);
  if (!normalizedUrl) return null;

  let targetUrl = normalizedUrl;
  try {
    const u = new URL(normalizedUrl);
    if (!u.searchParams.has('action')) {
      u.searchParams.set('action', 'getQuestions');
    }
    if (!u.searchParams.has('sheet')) {
      u.searchParams.set('sheet', 'data1');
    }
    targetUrl = u.toString();
  } catch {
    targetUrl = normalizedUrl;
  }

  try {
    const res = await fetch(targetUrl);
    if (!res.ok) return null;
    const json = await res.json();
    if (json.status === 'success' && Array.isArray(json.questions)) {
      const config: Partial<ExamConfig> = {};
      if (json.config) {
        if (json.config.schoolName) config.schoolName = json.config.schoolName;
        if (json.config.examName && json.config.examName !== 'TÊN KỲ KIỂM TRA') {
          config.examName = json.config.examName;
        } else {
          config.examName = 'KIỂM TRA THƯỜNG XUYÊN';
        }
        if (json.config.subject && json.config.subject !== 'MÔN') {
          config.subject = json.config.subject;
        } else {
          config.subject = 'TIN HỌC 6';
        }
        if (json.config.durationMinutes) {
          config.durationMinutes = Number(json.config.durationMinutes) || 15;
        }
        // D3: Khoảng thời gian cho phép làm kiểm tra (vd: 29/09/2026 - 12/10/2026)
        if (json.config.examDateRange !== undefined && json.config.examDateRange !== null) {
          const rawD3 = String(json.config.examDateRange).trim();
          if (rawD3) {
            config.examDateRange = rawD3;
          }
        }
        // E1: Trạng thái bật/tắt tự động chặn IP vi phạm số lần vào làm
        if (json.config.enableIpBlocking !== undefined) {
          const rawE = String(json.config.enableIpBlocking).trim().toUpperCase();
          config.enableIpBlocking = rawE === 'BẬT' || rawE === 'BAT' || rawE === 'TRUE' || json.config.enableIpBlocking === true;
        }
        // F1: Số lần cho phép 1 IP vào làm
        if (json.config.maxSubmissionsPerIp !== undefined) {
          const numF = parseInt(String(json.config.maxSubmissionsPerIp), 10);
          if (!isNaN(numF) && numF > 0) {
            config.maxSubmissionsPerIp = numF;
          }
        }
        // G1: Chế độ hoán đổi trắc nghiệm 1 đáp án (BẬT - BẬT, BẬT - TẮT, TẮT - BẬT, TẮT - TẮT)
        if (json.config.mcShuffleMode !== undefined) {
          const rawG = String(json.config.mcShuffleMode).trim().toUpperCase().replace(/\s+/g, '');
          if (rawG.includes('BẬT-BẬT') || rawG.includes('BAT-BAT') || rawG.includes('BAT_BAT')) {
            config.mcShuffleMode = 'BAT_BAT';
          } else if (rawG.includes('BẬT-TẮT') || rawG.includes('BAT-TAT') || rawG.includes('BAT_TAT')) {
            config.mcShuffleMode = 'BAT_TAT';
          } else if (rawG.includes('TẮT-BẬT') || rawG.includes('TAT-BAT') || rawG.includes('TAT_BAT')) {
            config.mcShuffleMode = 'TAT_BAT';
          } else if (rawG.includes('TẮT-TẮT') || rawG.includes('TAT-TAT') || rawG.includes('TAT_TAT')) {
            config.mcShuffleMode = 'TAT_TAT';
          }
        }
        // H1: Trạng thái bật/tắt hoán vị các câu hỏi đúng/sai
        if (json.config.shuffleTrueFalse !== undefined) {
          const rawH = String(json.config.shuffleTrueFalse).trim().toUpperCase();
          config.shuffleTrueFalse = rawH === 'BẬT' || rawH === 'BAT' || rawH === 'TRUE' || json.config.shuffleTrueFalse === true;
        }
        // I1: Trạng thái bật/tắt hoán vị các câu hỏi tự luận
        if (json.config.shuffleEssay !== undefined) {
          const rawI = String(json.config.shuffleEssay).trim().toUpperCase();
          config.shuffleEssay = rawI === 'BẬT' || rawI === 'BAT' || rawI === 'TRUE' || json.config.shuffleEssay === true;
        }
        // J1: Trạng thái bật/tắt kiểm tra (Bật / Tắt)
        if (json.config.isExamActive !== undefined) {
          const rawJ = String(json.config.isExamActive).trim().toUpperCase();
          config.isExamActive =
            rawJ !== 'TẮT' &&
            rawJ !== 'TAT' &&
            rawJ !== 'FALSE' &&
            rawJ !== 'OFF' &&
            json.config.isExamActive !== false;
        }
      }

      // Đảm bảo các câu hỏi có id và orderNumber chuẩn
      const questions: Question[] = json.questions.map((q: any, idx: number) => {
        const rawType = String(q.type || '').toLowerCase();
        let normalizedType: QuestionType = 'Trắc nghiệm 1 đáp án';
        if (rawType.includes('tự luận') || rawType.includes('tu luan')) {
          normalizedType = 'Tự luận';
        } else if (rawType.includes('đúng') || rawType.includes('dung') || rawType.includes('sai') || rawType.includes('true') || rawType.includes('false')) {
          normalizedType = 'Đúng / Sai';
        }

        return {
          id: q.id || idx + 1,
          orderNumber: q.orderNumber || idx + 1,
          type: normalizedType,
          content: q.content || `Câu hỏi ${idx + 1}`,
          optionA: q.optionA || (normalizedType === 'Đúng / Sai' ? 'Đúng' : ''),
          optionB: q.optionB || (normalizedType === 'Đúng / Sai' ? 'Sai' : ''),
          optionC: q.optionC || '',
          optionD: q.optionD || '',
          correctAnswer: q.correctAnswer ? String(q.correctAnswer).trim() : '',
          points: Number(q.points) || 0.5,
          category: q.category || (normalizedType === 'Tự luận' ? 'Tự luận & Tính toán' : normalizedType === 'Đúng / Sai' ? 'Đúng / Sai' : 'Trắc nghiệm'),
          explanation: q.explanation || '',
        };
      });

      return { config, questions };
    }
    return null;
  } catch (err) {
    console.warn('Lỗi khi tải câu hỏi từ data1:', err);
    return null;
  }
}

// 5.1. Lưu & Đồng bộ nội dung đề thi vào Google Sheets data1
export async function saveExamToData1(
  data1Url: string | undefined,
  config: ExamConfig,
  questions: Question[]
): Promise<{ success: boolean; message: string; syncedToData1: boolean }> {
  // Luôn lưu trữ an toàn vào LocalStorage (Bộ nhớ dữ liệu đề thi offline)
  try {
    localStorage.setItem('kiem_tra_thuong_xuyen_questions', JSON.stringify(questions));
    localStorage.setItem('kiem_tra_thuong_xuyen_config', JSON.stringify(config));
  } catch (err) {
    console.error('Lỗi khi lưu cục bộ vào storage:', err);
  }

  const normalizedUrl = normalizeAppsScriptUrl(data1Url);
  if (!normalizedUrl) {
    return {
      success: true,
      syncedToData1: false,
      message: `Đã lưu thành công ${questions.length} câu hỏi vào hệ thống data1. (Chưa cấu hình URL Google Sheets data1 để đồng bộ đám mây).`,
    };
  }

  // Chuyển đổi giá trị hiển thị chuẩn lưu vào ô Google Sheets:
  // E1: BẬT hoặc TẮT
  const enableIpBlockingText = config.enableIpBlocking === false ? 'TẮT' : 'BẬT';
  // F1: Số nguyên (số lần)
  const maxSubmissionsText = Number(config.maxSubmissionsPerIp) > 0 ? Number(config.maxSubmissionsPerIp) : 1;
  // G1: "BẬT - BẬT", "BẬT - TẮT", "TẮT - BẬT", "TẮT - TẮT"
  let mcShuffleModeText = 'BẬT - BẬT';
  if (config.mcShuffleMode === 'BAT_TAT') mcShuffleModeText = 'BẬT - TẮT';
  else if (config.mcShuffleMode === 'TAT_BAT') mcShuffleModeText = 'TẮT - BẬT';
  else if (config.mcShuffleMode === 'TAT_TAT') mcShuffleModeText = 'TẮT - TẮT';
  else if (config.mcShuffleMode === 'BAT_BAT') mcShuffleModeText = 'BẬT - BẬT';
  // H1: BẬT hoặc TẮT
  const shuffleTrueFalseText = config.shuffleTrueFalse === false ? 'TẮT' : 'BẬT';
  // I1: BẬT hoặc TẮT
  const shuffleEssayText = config.shuffleEssay === true ? 'BẬT' : 'TẮT';
  // J1: Bật hoặc Tắt
  const isExamActiveText = config.isExamActive === false ? 'Tắt' : 'Bật';

  const payload = {
    action: 'saveExam',
    config: {
      schoolName: config.schoolName, // C1
      examName: config.examName, // A1
      subject: config.subject, // B1
      durationMinutes: config.durationMinutes, // D1
      examDateRange: (config.examDateRange || '').trim(), // D3: Khoảng thời gian cho phép làm kiểm tra
      enableIpBlocking: enableIpBlockingText, // E1
      maxSubmissionsPerIp: maxSubmissionsText, // F1
      mcShuffleMode: mcShuffleModeText, // G1
      shuffleTrueFalse: shuffleTrueFalseText, // H1
      shuffleEssay: shuffleEssayText, // I1
      isExamActive: isExamActiveText, // J1
    },
    questions: questions.map((q, idx) => ({
      orderNumber: q.orderNumber || idx + 1,
      type: q.type,
      content: q.content,
      optionA: q.optionA || '',
      optionB: q.optionB || '',
      optionC: q.optionC || '',
      optionD: q.optionD || '',
      correctAnswer: q.correctAnswer,
      points: Number(q.points) || 1.0,
      category: q.category || '',
    })),
  };

  try {
    // Gửi bằng mode 'no-cors' với Content-Type text/plain để vượt qua rào cản CORS của Google Apps Script
    await fetch(normalizedUrl, {
      method: 'POST',
      mode: 'no-cors',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify(payload),
    });

    return {
      success: true,
      syncedToData1: true,
      message: `Đã lưu và đồng bộ thành công ${questions.length} câu hỏi vào Google Sheets data1!`,
    };
  } catch (error) {
    console.warn('Lỗi khi gửi đề thi lên data1:', error);
    return {
      success: true,
      syncedToData1: false,
      message: `Đã lưu vào bộ nhớ máy, nhưng gặp lỗi kết nối tới Google Sheets data1.`,
    };
  }
}

// 6. Tải bảng xếp hạng và danh sách nộp bài từ Google Sheets data2
export async function fetchSubmissionsFromData2(data2Url: string): Promise<SubmissionRecord[]> {
  if (!data2Url || !data2Url.trim()) return [];

  let targetUrl = data2Url.trim();
  try {
    const u = new URL(targetUrl);
    if (!u.searchParams.has('action')) {
      u.searchParams.set('action', 'getSubmissions');
    }
    if (!u.searchParams.has('sheet')) {
      u.searchParams.set('sheet', 'data2');
    }
    u.searchParams.set('_t', Date.now().toString());
    targetUrl = u.toString();
  } catch {
    targetUrl = data2Url.trim();
  }

  try {
    const res = await fetch(targetUrl, { cache: 'no-store' });
    if (!res.ok) return [];
    const json = await res.json();
    if (json.status === 'success' && Array.isArray(json.data)) {
      return json.data.map((item: any, index: number) => {
        let duration = item.totalDuration || '00:15';
        if (typeof duration === 'string' && duration.includes('T')) {
          try {
            const d = new Date(duration);
            // In Google Sheets, time-only values like 00:15 or 15:00 stored as 1899-12-30
            const m = d.getMinutes().toString().padStart(2, '0');
            const s = d.getSeconds().toString().padStart(2, '0');
            duration = `${m}:${s}`;
          } catch {
            duration = '00:15';
          }
        }
        const rawIp =
          item.ipAddress ??
          item.ipHocSinh ??
          item['Cột I'] ??
          item['cột I'] ??
          item['Cột i'] ??
          item['cot i'] ??
          item['Cot I'] ??
          item.columnI ??
          item.colI ??
          item['IP học sinh'] ??
          item['IP Học Sinh'] ??
          item['ip_hoc_sinh'] ??
          item['Cột 9'] ??
          item['cột 9'] ??
          item.col9 ??
          item.column9 ??
          (Array.isArray(item) ? item[8] : undefined) ??
          item[8] ??
          item.ip ??
          item.clientIp ??
          item.ipThueBao ??
          item['Địa chỉ IP'] ??
          item['IP máy tính'] ??
          item['IP thuê bao'] ??
          item['IP'] ??
          '';
        const parsedIp = typeof rawIp === 'string' ? rawIp.trim() : String(rawIp || '').trim();
        const cleanIp = extractCleanIp(parsedIp);

        const rawStatus =
          item.status ??
          item['Trạng thái'] ??
          item['trạng thái'] ??
          item['Trang thai'] ??
          item['trang thai'] ??
          item['Cột J'] ??
          item['cột J'] ??
          item['Cột 10'] ??
          item['cột 10'] ??
          item.statusCol ??
          (Array.isArray(item) ? item[9] : undefined) ??
          '';
        const parsedStatus = typeof rawStatus === 'string' ? rawStatus.trim() : String(rawStatus || '').trim();
        // Kiểm tra xem dòng này có trạng thái chặn không (nếu giáo viên ghi 'Bỏ chặn' hoặc 'Bình thường' -> KHÔNG CHẶN)
        const isBlockedRow = Boolean(
          (item.isBlocked === true && !hasUnblockKeyword(parsedStatus)) ||
          isStatusBlockedMarker(parsedStatus) ||
          hasBlockMarker(parsedIp)
        );

        return {
          stt: item.stt || index + 1,
          studentName: String(item.studentName ?? 'Học sinh'),
          className: String(item.className ?? '6a6'),
          totalScore: Number(item.totalScore) || 0,
          maxScore: 10,
          scoreString: item.scoreString || '',
          startTime: formatExamDateTime(item.startTime || (item.totalDuration?.includes('T') ? item.totalDuration : '')),
          endTime: formatExamDateTime(item.endTime),
          totalDuration: formatExamDuration(item.totalDuration, item.startTime, item.endTime),
          ipAddress: cleanIp || parsedIp,
          status: parsedStatus || (isBlockedRow ? 'Chặn' : ''),
          isBlocked: isBlockedRow,
          timestamp: Date.now() - (json.data.length - index) * 60000,
          syncedToData2: true,
          questionResults: [],
        };
      });
    }
    return [];
  } catch (err) {
    console.warn('Không thể tải dữ liệu bảng xếp hạng từ data2:', err);
    return [];
  }
}

// Bộ nhớ đệm chống gửi trùng lệnh ghi "Chặn" liên tiếp trong thời gian ngắn (15 giây)
const recentAutoBlockRequests = new Map<string, number>();

/**
 * Đánh giá trạng thái chặn của 1 IP dựa trên dữ liệu đã tải từ data2:
 * Khi bật "Tự động chặn IP vi phạm" (enableIpBlocking === true):
 * 1. Dò trong data2 xem IP hiện tại đã bị chặn hay chưa (Cột J = "Chặn" hoặc Cột I có dấu Block).
 * 2. Nếu CHƯA bị chặn: đếm số lần IP đó đã làm bài trong kỳ thi hiện tại (loại trừ các dòng đã được GV ghi rõ "Bỏ chặn" / "Mở chặn").
 * 3. Nếu số lần đã làm >= số lần cho phép (maxSubmissionsPerIp):
 *    -> Tự động ghi nhận trạng thái "Chặn" vào Google Sheets data2 (Cột J)!
 *    -> Xóa sạch lịch sử JSON cục bộ của IP này để khi giáo viên mở chặn lần sau HS làm tiếp được ngay.
 *    -> Đánh dấu IP bị chặn ngay lập tức.
 */
export async function evaluateAndAutoBlockIpFromSheetList(
  data2Url: string,
  list: SubmissionRecord[],
  targetIp: string,
  examDateRange?: string | null,
  maxSubmissionsPerIp?: number,
  enableIpBlocking = true
): Promise<{
  isBlocked: boolean;
  blockedList: string[];
  submissionCountOnSheet: number;
  isOverLimit: boolean;
  autoBlockedNow: boolean;
}> {
  const cleanTarget = extractCleanIp(targetIp);
  if (!cleanTarget) {
    return { isBlocked: false, blockedList: [], submissionCountOnSheet: 0, isOverLimit: false, autoBlockedNow: false };
  }

  // Danh sách chặn hiện có từ Google Sheet data2
  const blockedList = extractBlockedIpsFromSubmissions(list, examDateRange);

  // Nếu tính năng "Tự động chặn IP vi phạm" đang TẮT -> không đếm và không ghi trạng thái "Chặn"
  if (enableIpBlocking === false) {
    return {
      isBlocked: false,
      blockedList,
      submissionCountOnSheet: 0,
      isOverLimit: false,
      autoBlockedNow: false,
    };
  }

  // 1. Lọc tất cả các dòng bài làm của IP hiện tại trong kỳ kiểm tra hiện tại (D3)
  const targetSubmissions = list.filter((s) => {
    const sIp = extractCleanIp(s.ipAddress);
    if (!sIp || sIp !== cleanTarget) return false;
    if (examDateRange) {
      const subTime = s.endTime || s.startTime || s.timestamp || 0;
      if (!isDateWithinExamPeriod(subTime, examDateRange)) return false;
    }
    return true;
  });

  // 2. Bước 1: Dò trong data2 xem IP hiện tại đã bị chặn hay chưa & đếm số lần đã làm
  let isAlreadyBlocked = false;
  let hasExplicitUnblock = false;
  let activeSubmissionCount = 0;

  for (const s of targetSubmissions) {
    const rawStatus = String(s.status || '').trim();
    const rowUnblocked = hasUnblockKeyword(rawStatus) || hasUnblockKeyword(s.ipAddress);

    if (rowUnblocked) {
      // Dòng này được giáo viên ghi rõ "Bỏ chặn" / "Mở chặn" / "Bình thường" -> không tính chặn và không cộng vào số lần vi phạm
      hasExplicitUnblock = true;
      continue;
    }

    // Dòng bài làm chưa được bỏ chặn -> cộng vào số lần đã làm trong data2
    activeSubmissionCount++;

    if (
      isStatusBlockedMarker(rawStatus) ||
      hasBlockMarker(s.ipAddress) ||
      s.isBlocked === true
    ) {
      isAlreadyBlocked = true;
    }
  }

  const limit = Number(maxSubmissionsPerIp);
  const hasLimit = !isNaN(limit) && limit > 0;
  const isOverLimit = hasLimit && activeSubmissionCount >= limit;

  let autoBlockedNow = false;
  let finalIsBlocked = isAlreadyBlocked;

  // 3. Bước 2: Nếu IP hiện tại CHƯA bị chặn trong data2, kiểm tra số lần đã làm >= số lần cho phép
  //    -> Tự động ghi nhận trạng thái "Chặn" vào Google Sheets data2!
  if (!isAlreadyBlocked && isOverLimit) {
    finalIsBlocked = true;
    autoBlockedNow = true;

    if (data2Url && data2Url.trim()) {
      const dedupKey = `${data2Url.trim()}__${cleanTarget}`;
      const lastSentAt = recentAutoBlockRequests.get(dedupKey) || 0;
      const now = Date.now();
      if (now - lastSentAt > 15000) {
        recentAutoBlockRequests.set(dedupKey, now);
        try {
          await sendIpBlockUpdateToSheet(data2Url, cleanTarget, true);
        } catch (err) {
          console.warn('Không thể ghi trạng thái Chặn lên data2:', err);
        }
      }
    }
  }

  // Nếu bị chặn (đã chặn từ trước hoặc vừa ghi nhận chặn do quá số lần):
  // Xóa sạch lịch sử JSON cục bộ của IP này để khi giáo viên mở chặn lần sau HS làm tiếp được ngay
  if (finalIsBlocked) {
    clearIpHistoryAndDeviceEntries(cleanTarget);
  } else if (hasExplicitUnblock || targetSubmissions.length === 0) {
    // Nếu giáo viên đã mở chặn hoặc đã xóa dữ liệu IP này trên data2 -> dọn sạch bộ đếm cục bộ
    clearIpHistoryAndDeviceEntries(cleanTarget);
  }

  const cleanedBlockedList = finalIsBlocked
    ? (blockedList.some((b) => extractCleanIp(b) === cleanTarget) ? blockedList : [...blockedList, cleanTarget])
    : blockedList.filter((b) => extractCleanIp(b) !== cleanTarget);

  return {
    isBlocked: finalIsBlocked,
    blockedList: cleanedBlockedList,
    submissionCountOnSheet: activeSubmissionCount,
    isOverLimit,
    autoBlockedNow,
  };
}

/**
 * Kiểm tra trực tiếp tức thời với Google Sheet data2 xem địa chỉ IP này có đang bị Chặn hay không.
 * Khi bật "Tự động chặn IP vi phạm":
 * - Dò trong data2 xem IP hiện tại đã chặn hay chưa.
 * - Nếu chưa chặn thì đếm số lần đã làm; nếu >= số lần cho phép thì ghi nhận trạng thái "Chặn" vào data2.
 */
export async function checkLiveIpBlockedOnSheet(
  data2Url: string,
  targetIp: string,
  examDateRange?: string | null,
  maxSubmissionsPerIp?: number,
  enableIpBlocking = true
): Promise<{
  isBlocked: boolean;
  blockedList: string[];
  submissionCountOnSheet: number;
  isOverLimit: boolean;
  autoBlockedNow: boolean;
}> {
  if (!data2Url || !data2Url.trim() || !targetIp || enableIpBlocking === false) {
    return { isBlocked: false, blockedList: [], submissionCountOnSheet: 0, isOverLimit: false, autoBlockedNow: false };
  }
  const cleanTarget = extractCleanIp(targetIp);
  if (!cleanTarget) {
    return { isBlocked: false, blockedList: [], submissionCountOnSheet: 0, isOverLimit: false, autoBlockedNow: false };
  }

  try {
    const list = await fetchSubmissionsFromData2(data2Url);
    return await evaluateAndAutoBlockIpFromSheetList(
      data2Url,
      list,
      cleanTarget,
      examDateRange,
      maxSubmissionsPerIp,
      enableIpBlocking
    );
  } catch (err) {
    console.warn('Lỗi kiểm tra trạng thái chặn trực tiếp trên Sheet:', err);
    return { isBlocked: false, blockedList: [], submissionCountOnSheet: 0, isOverLimit: false, autoBlockedNow: false };
  }
}

// 5. Thông báo đẩy (Web Push & In-app Browser Notifications)
export async function requestNotificationPermission(): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return false;
  }
  if (Notification.permission === 'granted') {
    return true;
  }
  if (Notification.permission !== 'denied') {
    try {
      const permission = await Notification.requestPermission();
      return permission === 'granted';
    } catch {
      return false;
    }
  }
  return false;
}

export function showPushNotification(title: string, body: string): void {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission === 'granted') {
    try {
      new Notification(title, {
        body,
        icon: '/favicon.ico',
        badge: '/favicon.ico',
      });
    } catch {
      // ignore
    }
  }
}
