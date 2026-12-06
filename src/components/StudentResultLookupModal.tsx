import React, { useState, useEffect, useRef } from 'react';
import { X, Search, Download, Globe, AlertCircle, CheckCircle2, ArrowLeft, Award, Loader2 } from 'lucide-react';
import { toPng } from 'html-to-image';
import { ExamConfig, SubmissionRecord } from '../types';
import { fetchClientIp } from '../utils/ipService';
import { formatStudentName, formatClassName } from '../utils/studentFormatting';
import { extractCleanIp } from '../utils/ipViolationService';
import {
  fetchSubmissionsFromData2,
  getSubmissionHistory,
  compareSubmissionsNewestFirst,
} from '../utils/syncService';
import { formatVietnameseFullDate } from '../utils/dateUtils';
import { scoreToVietnameseWords, getTeacherRemark } from './VietnameseExamPaper';

interface StudentResultLookupModalProps {
  isOpen: boolean;
  onClose: () => void;
  config: ExamConfig;
}

function stripVietnameseAccents(str: string): string {
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function normalizeNameForMatch(name: string | undefined | null): string {
  return stripVietnameseAccents(String(name || ''))
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function normalizeClassForMatch(cls: string | undefined | null): string {
  return stripVietnameseAccents(String(cls || ''))
    .trim()
    .replace(/\s+/g, '')
    .toLowerCase();
}

export const StudentResultLookupModal: React.FC<StudentResultLookupModalProps> = ({
  isOpen,
  onClose,
  config,
}) => {
  const [studentName, setStudentName] = useState('');
  const [className, setClassName] = useState('');
  const [clientIp, setClientIp] = useState('');
  const [isLoadingIp, setIsLoadingIp] = useState(true);
  const [isSearching, setIsSearching] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [matchedResults, setMatchedResults] = useState<SubmissionRecord[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isDownloading, setIsDownloading] = useState(false);
  const [downloadSuccess, setDownloadSuccess] = useState(false);

  const resultCardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    let isMounted = true;
    setErrorMessage('');
    setDownloadSuccess(false);
    setIsLoadingIp(true);

    fetchClientIp()
      .then((ip) => {
        if (!isMounted) return;
        setClientIp(ip || '');
        setIsLoadingIp(false);
      })
      .catch(() => {
        if (!isMounted) return;
        setIsLoadingIp(false);
      });

    return () => {
      isMounted = false;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const activeResult = matchedResults[selectedIndex] || null;

  const handleLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    const formattedName = formatStudentName(studentName);
    const formattedClass = formatClassName(className);

    if (!formattedName) {
      setErrorMessage('Vui lòng nhập đầy đủ Họ và Tên học sinh!');
      return;
    }
    if (!formattedClass) {
      setErrorMessage('Vui lòng nhập Lớp của học sinh!');
      return;
    }

    setStudentName(formattedName);
    setClassName(formattedClass);
    setErrorMessage('');
    setIsSearching(true);

    try {
      let currentIp = clientIp;
      if (!currentIp) {
        currentIp = await fetchClientIp();
        if (currentIp) setClientIp(currentIp);
      }

      const cleanCurrentIp = extractCleanIp(currentIp);
      if (!cleanCurrentIp) {
        setErrorMessage('Không thể xác định địa chỉ IP thiết bị hiện tại. Vui lòng kiểm tra kết nối mạng và thử lại!');
        setIsSearching(false);
        return;
      }

      // Luôn tra cứu dữ liệu mới nhất từ Google Sheets Data2 (chỉ fallback bộ nhớ máy nếu chưa cấu hình data2Url)
      let records: SubmissionRecord[] = [];
      if (config.data2Url && config.data2Url.trim()) {
        records = await fetchSubmissionsFromData2(config.data2Url);
      } else {
        records = getSubmissionHistory();
      }

      const targetNameNorm = normalizeNameForMatch(formattedName);
      const targetClassNorm = normalizeClassForMatch(formattedClass);

      // Chỉ cho xem khi CẢ 3 THÔNG TIN (Họ tên, Lớp, IP máy) đều khớp nhau
      const matches = records
        .filter((rec) => {
          const recNameNorm = normalizeNameForMatch(rec.studentName);
          const recClassNorm = normalizeClassForMatch(rec.className);
          const recCleanIp = extractCleanIp(rec.ipAddress);

          return (
            recNameNorm === targetNameNorm &&
            recClassNorm === targetClassNorm &&
            Boolean(recCleanIp) &&
            recCleanIp === cleanCurrentIp
          );
        })
        .sort(compareSubmissionsNewestFirst);

      if (matches.length === 0) {
        setMatchedResults([]);
        setErrorMessage(
          'Không tìm thấy thông tin - Hoặc bạn không thể xem kết quả của HS khác.\nVui lòng kiểm tra lại!'
        );
      } else {
        setMatchedResults(matches);
        setSelectedIndex(0);
        setErrorMessage('');
      }
    } catch (err) {
      console.error('Lỗi tra cứu kết quả:', err);
      setErrorMessage('Không thể kết nối đến dữ liệu điểm. Vui lòng thử lại sau!');
    } finally {
      setIsSearching(false);
    }
  };

  const handleDownloadImage = async () => {
    if (!resultCardRef.current || !activeResult) return;
    try {
      setIsDownloading(true);
      setDownloadSuccess(false);

      if (document.fonts) {
        await document.fonts.ready;
      }

      const node = resultCardRef.current;
      const scrollWidth = Math.max(node.scrollWidth, 720);
      const scrollHeight = node.scrollHeight;

      const dataUrl = await toPng(node, {
        pixelRatio: 2,
        cacheBust: true,
        backgroundColor: '#ffffff',
        skipFonts: true,
        width: scrollWidth,
        height: scrollHeight,
        style: {
          width: `${scrollWidth}px`,
          height: `${scrollHeight}px`,
          maxHeight: 'none',
          overflow: 'visible',
        },
      });

      const safeName = (activeResult.studentName || 'HocSinh')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .replace(/[^a-zA-Z0-9]/g, '_');
      const safeClass = (activeResult.className || 'Lop').replace(/[^a-zA-Z0-9]/g, '_');

      const link = document.createElement('a');
      link.download = `KetQua_${safeName}_${safeClass}.png`;
      link.href = dataUrl;
      link.click();

      setDownloadSuccess(true);
      setTimeout(() => setDownloadSuccess(false), 3500);
    } catch (err) {
      console.error('Lỗi tải ảnh kết quả:', err);
      setErrorMessage('Không thể tạo file ảnh kết quả. Vui lòng thử lại!');
    } finally {
      setIsDownloading(false);
    }
  };

  const handleResetLookup = () => {
    setMatchedResults([]);
    setSelectedIndex(0);
    setErrorMessage('');
    setDownloadSuccess(false);
  };

  const handleCloseModal = () => {
    setMatchedResults([]);
    setSelectedIndex(0);
    setErrorMessage('');
    setDownloadSuccess(false);
    setStudentName('');
    setClassName('');
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Modal Header */}
        <div className="px-4 sm:px-6 py-3.5 bg-gradient-to-r from-sky-600 to-blue-700 text-white flex items-center justify-between gap-3 flex-shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-white/15 border border-white/25 flex items-center justify-center flex-shrink-0">
              <Award className="w-4 h-4 text-white" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-extrabold tracking-tight truncate">
                XEM KẾT QUẢ KIỂM TRA
              </h3>
              <p className="text-[11px] text-sky-100 truncate">
                Xác thực đồng thời Họ tên, Lớp và IP thiết bị
              </p>
            </div>
          </div>
          <button
            onClick={handleCloseModal}
            type="button"
            className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white transition-colors cursor-pointer flex-shrink-0"
            title="Đóng"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-4 sm:p-6 overflow-y-auto flex-1 bg-slate-50/70">
          {!activeResult ? (
            /* STEP 1: STUDENT VERIFICATION FORM */
            <form onSubmit={handleLookup} className="max-w-lg mx-auto bg-white p-5 sm:p-6 rounded-2xl border border-slate-200 shadow-xs space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap pb-3 border-b border-slate-100">
                <span className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                  Nhập thông tin tra cứu
                </span>
                <span className="inline-flex items-center gap-1.5 text-xs font-mono font-semibold px-2.5 py-1 rounded-lg bg-sky-50 text-sky-800 border border-sky-200">
                  <Globe className="w-3.5 h-3.5 text-sky-600" />
                  <span>IP máy:</span>
                  <strong>{isLoadingIp ? 'Đang nhận diện...' : (extractCleanIp(clientIp) || 'Chưa rõ')}</strong>
                </span>
              </div>

              {errorMessage && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex flex-col items-center justify-center text-center gap-1.5">
                  <AlertCircle className="w-4 h-4 flex-shrink-0 text-rose-600" />
                  <span className="font-medium leading-relaxed whitespace-pre-line">{errorMessage}</span>
                </div>
              )}

              <div>
                <label
                  htmlFor="lookup-student-name"
                  className="block text-xs font-bold text-slate-700 mb-1.5 uppercase tracking-wider"
                >
                  Họ và Tên học sinh <span className="text-rose-500">*</span>
                </label>
                <input
                  id="lookup-student-name"
                  type="text"
                  value={studentName}
                  onChange={(e) => setStudentName(e.target.value)}
                  onBlur={() => {
                    if (studentName.trim()) {
                      setStudentName(formatStudentName(studentName));
                    }
                  }}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-sky-500 focus:border-sky-500 text-sm font-medium bg-white"
                  autoFocus
                />
              </div>

              <div>
                <label
                  htmlFor="lookup-student-class"
                  className="block text-xs font-bold text-slate-700 mb-1.5 uppercase tracking-wider"
                >
                  Lớp <span className="text-rose-500">*</span>
                </label>
                <input
                  id="lookup-student-class"
                  type="text"
                  value={className}
                  onChange={(e) => setClassName(e.target.value.toUpperCase())}
                  onBlur={() => {
                    if (className.trim()) {
                      setClassName(formatClassName(className));
                    }
                  }}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-sky-500 focus:border-sky-500 text-sm font-medium bg-white uppercase"
                />
              </div>

              <div className="pt-1 flex items-center gap-2.5">
                <button
                  type="submit"
                  disabled={isSearching || isLoadingIp}
                  className="flex-1 py-2.5 px-4 rounded-xl font-bold text-sm text-white bg-gradient-to-r from-sky-600 to-blue-600 hover:from-sky-700 hover:to-blue-700 disabled:opacity-60 disabled:cursor-not-allowed flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer"
                >
                  {isSearching ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Đang tìm kiếm</span>
                    </>
                  ) : (
                    <>
                      <Search className="w-4 h-4" />
                      <span>Xem kết quả</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          ) : (
            /* STEP 2: SCORE & TEACHER REMARK CARD (EXACTLY MATCHING TEMPLATE) */
            <div className="space-y-4">
              {/* Attempt selector if student has multiple matching submissions in Data2 */}
              {matchedResults.length > 1 && (
                <div className="flex items-center justify-between flex-wrap gap-2 bg-white px-4 py-2.5 rounded-xl border border-slate-200 text-xs">
                  <span className="font-bold text-slate-700">
                    Tìm thấy {matchedResults.length} lần làm bài khớp thông tin:
                  </span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {matchedResults.map((item, idx) => (
                      <button
                        key={`${item.stt}-${item.endTime}-${idx}`}
                        type="button"
                        onClick={() => setSelectedIndex(idx)}
                        className={`px-3 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
                          idx === selectedIndex
                            ? 'bg-sky-600 text-white shadow-xs'
                            : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                        }`}
                      >
                        Lần {matchedResults.length - idx} ({String(item.totalScore).replace('.', ',')} đ)
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {errorMessage && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 flex-shrink-0" />
                  <span className="font-medium">{errorMessage}</span>
                </div>
              )}

              {downloadSuccess && (
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
                  <span className="font-bold">Đã tải về file ảnh kết quả (.PNG) thành công!</span>
                </div>
              )}

              {/* Scrollable preview container for mobile so the card never squishes */}
              <div className="overflow-x-auto pb-1">
                <div
                  ref={resultCardRef}
                  className="w-full min-w-[680px] max-w-[820px] mx-auto bg-white p-3 sm:p-4"
                  style={{ boxSizing: 'border-box' }}
                >
                  {/* Delicate dashed border matching the exact exam header & score box screenshot */}
                  <div className="border border-dashed border-blue-900/35 p-4 sm:p-6 bg-[#fefefe] font-serif text-slate-800">
                    {/* HEADER SECTION */}
                    <div className="grid grid-cols-12 gap-3 pb-4 border-b-2 border-slate-900 text-xs leading-relaxed">
                      {/* Top Left: School & Student Info */}
                      <div className="col-span-7 space-y-1 pr-2">
                        <p className="font-extrabold uppercase text-[13px] tracking-wide text-slate-900">
                          {config.schoolName || 'TRƯỜNG THCS VÕ VĂN KIỆT - P. PHÚ MỸ'}
                        </p>
                        <div className="pt-1 space-y-1">
                          <p className="text-slate-800">
                            Họ và tên thí sinh:{' '}
                            <strong className="text-slate-950 uppercase font-sans text-sm font-black underline decoration-slate-400 underline-offset-4">
                              {activeResult.studentName}
                            </strong>
                          </p>
                          <div className="flex items-center gap-6">
                            <p className="text-slate-800">
                              Lớp:{' '}
                              <strong className="text-slate-950 font-sans text-sm font-extrabold uppercase">
                                {activeResult.className}
                              </strong>
                            </p>
                            <p className="text-slate-800">
                              SBD :{' '}
                              <strong className="text-slate-950 font-mono text-xs sm:text-[13px] font-bold tracking-tight">
                                {extractCleanIp(activeResult.ipAddress) || extractCleanIp(clientIp)}
                              </strong>
                            </p>
                          </div>
                          <p className="text-slate-700 italic text-[11px] pt-0.5">
                            {formatVietnameseFullDate(activeResult.endTime, activeResult.timestamp)}
                          </p>
                        </div>
                      </div>

                      {/* Top Right: Exam Title, Subject, Duration */}
                      <div className="col-span-5 text-right pl-2 border-l border-slate-300 space-y-0.5">
                        <h2 className="font-extrabold uppercase text-[13px] tracking-wide text-slate-900">
                          {config.examName || 'KIỂM TRA THƯỜNG XUYÊN'}
                        </h2>
                        <p className="font-bold text-slate-900 text-xs">
                          MÔN: <span className="uppercase">{config.subject}</span>
                        </p>
                        <p className="text-[11px] text-slate-600">
                          Thời gian làm bài: <strong className="text-slate-800">{config.durationMinutes} phút</strong>
                        </p>
                        <p className="text-[10px] text-slate-500 italic">
                          (Không kể thời gian phát đề)
                        </p>
                      </div>
                    </div>

                    {/* SCORE & TEACHER REMARK BOX */}
                    <div className="mt-4 border-2 border-slate-900 text-xs">
                      <div className="grid grid-cols-12 divide-x-2 divide-slate-900">
                        {/* LEFT BOX: ĐIỂM (Bằng số & Bằng chữ) */}
                        <div className="col-span-4 flex flex-col">
                          <div className="py-1 bg-slate-100 text-center font-black uppercase tracking-wider text-slate-900 border-b-2 border-slate-900 text-xs">
                            ĐIỂM
                          </div>
                          <div className="grid grid-cols-2 divide-x divide-slate-400 border-b border-slate-400 text-[11px] text-center bg-slate-50/60 font-semibold py-0.5">
                            <div>Bằng số</div>
                            <div>Bằng chữ</div>
                          </div>
                          <div className="grid grid-cols-2 divide-x divide-slate-400 flex-1 min-h-[82px] items-center bg-white">
                            {/* Score Number */}
                            <div className="flex flex-col items-center justify-center p-2 text-center">
                              <span className="font-serif font-black text-4xl sm:text-5xl text-red-600 tracking-tight leading-none">
                                {String(activeResult.totalScore).replace('.', ',')}
                              </span>
                              <span className="text-[10px] text-slate-500 font-sans mt-0.5 font-bold">
                                /{activeResult.maxScore || 10} đ
                              </span>
                            </div>
                            {/* Score in Words */}
                            <div className="p-2 flex items-center justify-center text-center">
                              <span className="font-bold text-red-700 italic text-xs leading-snug">
                                {scoreToVietnameseWords(activeResult.totalScore)}
                              </span>
                            </div>
                          </div>
                        </div>

                        {/* RIGHT BOX: LỜI PHÊ CỦA THẦY CÔ GIÁO */}
                        <div className="col-span-8 flex flex-col justify-between">
                          <div className="py-1 bg-slate-100 text-center font-black uppercase tracking-wider text-slate-900 border-b-2 border-slate-900 text-xs">
                            LỜI PHÊ CỦA THẦY CÔ GIÁO
                          </div>
                          <div className="p-3 flex-1 flex flex-col justify-between space-y-2 bg-white">
                            <p className="font-serif italic text-slate-800 text-[12px] leading-relaxed text-justify px-1">
                              &ldquo;{getTeacherRemark(activeResult.totalScore, activeResult.maxScore || 10)}&rdquo;
                            </p>
                            <div className="space-y-1 text-slate-300 select-none text-[11px] overflow-hidden whitespace-nowrap">
                              <div>....................................................................................................................................................</div>
                              <div>....................................................................................................................................................</div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="px-4 sm:px-6 py-3 bg-white border-t border-slate-200 flex items-center justify-between gap-2 flex-wrap flex-shrink-0">
          {activeResult ? (
            <>
              <button
                type="button"
                onClick={handleResetLookup}
                className="px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Tra cứu khác</span>
              </button>

              <div className="flex items-center gap-2 ml-auto">
                <button
                  type="button"
                  onClick={handleDownloadImage}
                  disabled={isDownloading}
                  className="px-4 py-2 rounded-xl text-xs sm:text-sm font-bold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 flex items-center gap-2 shadow-sm transition-colors cursor-pointer"
                >
                  {isDownloading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Đang xuất ảnh...</span>
                    </>
                  ) : (
                    <>
                      <Download className="w-4 h-4" />
                      <span>Tải ảnh kết quả</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleCloseModal}
                  className="px-4 py-2 rounded-xl text-xs sm:text-sm font-bold text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer"
                >
                  Đóng
                </button>
              </div>
            </>
          ) : (
            <button
              type="button"
              onClick={handleCloseModal}
              className="ml-auto px-4 py-2 rounded-xl text-xs sm:text-sm font-bold text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer"
            >
              Đóng
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
