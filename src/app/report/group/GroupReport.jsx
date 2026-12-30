"use client";

import React, { useEffect, useState, useTransition } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useQueryState, parseAsString } from "nuqs";

import Select from "@/components/Select";
import DateInput from "@/components/DateInput";
import TranscriberReportTable from "./TranscriberReportTable";
import ReviewerReportTable from "./ReviewerReportTable";
import FinalReviewerTable from "./FinalReviewerTable";
import { getCurrentReportCycle, getSiblingReportCycle } from "@/utils/report-date-utils";
import { calculatePay } from "@/lib/calculatePay";

const GroupReport = ({ groups }) => {
  // [Reason] Results remember which group/dates they belong to, so they can't be shown with another group's pay rate
  const [data, setData] = useState({
    key: "",
    error: "",
    users: [],
    reviewers: [],
    finalReviewers: [],
  });

  const [selectGroup, setSelectGroup] = useQueryState("grp", parseAsString.withDefault(""));
  const [fromDate, setFromDate] = useQueryState("from", parseAsString.withDefault(""));
  const [toDate, setToDate] = useQueryState("to", parseAsString.withDefault(""));
  const [isPending, startTransition] = useTransition();

  const dates = { from: fromDate, to: toDate };
  const hasDates = Boolean(fromDate && toDate);
  // [Reason] Derived, so a cancelled request can't hide the spinner for the newer one
  const requestKey = `${selectGroup}|${fromDate}|${toDate}`;
  const isLoading = data.key !== requestKey;

  /* ================= INIT DATES ================= */
  useEffect(() => {
    if (!fromDate && !toDate) {
      const cycle = getCurrentReportCycle();
      setFromDate(cycle.from);
      setToDate(cycle.to);
    }
  }, [fromDate, toDate, setFromDate, setToDate]);

  /* ================= FETCH GROUP DATA ================= */
  useEffect(() => {
    // [Reason] The API needs both dates, so don't send a request that is sure to fail
    if (!selectGroup || !fromDate || !toDate) return;

    const controller = new AbortController();
    const key = `${selectGroup}|${fromDate}|${toDate}`;

    async function fetchData() {
      try {
        const params = new URLSearchParams({
          groupId: selectGroup,
          from: fromDate,
          to: toDate,
        });

        const res = await fetch(
          `/api/report/department/group?${params}`,
          { signal: controller.signal, cache: "no-store" }
        );

        if (!res.ok) throw new Error("Failed to fetch");

        const json = await res.json();
        if (controller.signal.aborted) return;
        setData({
          key,
          error: "",
          users: json.users || [],
          reviewers: json.reviewers || [],
          finalReviewers: json.finalReviewers || [],
        });
      } catch (err) {
        if (controller.signal.aborted) return;
        console.error(err);
        // [Reason] Show a failure as an error, never as old or zero pay
        setData({
          key,
          error: "Could not load this report. Please reload the page to try again.",
          users: [],
          reviewers: [],
          finalReviewers: [],
        });
      }
    }

    fetchData();
    return () => controller.abort();
  }, [selectGroup, fromDate, toDate]);

  /* ================= RENDER ================= */
  return (
    <div className="w-full px-4 pb-20 font-sans">
      {/* FILTER BAR */}
      <form className="sticky top-0 z-30 bg-base-100 dark:bg-neutral-900 border-b border-base-300 py-1 flex flex-wrap gap-4 justify-between items-end">
        <Select
          title="group_id"
          label="Group"
          options={groups}
          selectedOption={selectGroup}
          handleOptionChange={(e) => setSelectGroup(e.target.value)}
        />

        <div className="flex items-end gap-2">
          <DateInput
            label="from"
            selectedDate={dates.from}
            handleDateChange={(e) =>
              setFromDate(e.target.value)
            }
            isReport
            labelPrefix={
              <button
                type="button"
                className="btn btn-xs btn-square  h-5 w-5 min-h-0"
                onClick={() =>
                  startTransition(() => {
                    const cycle = getSiblingReportCycle(dates.from, "prev");
                    setFromDate(cycle.from);
                    setToDate(cycle.to);
                  })
                }
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
            }
          />

          <DateInput
            label="to"
            selectedDate={dates.to}
            handleDateChange={(e) =>
              setToDate(e.target.value)
            }
            isReport
            labelSuffix={
              <button
                type="button"
                className="btn btn-xs btn-square  h-5 w-5 min-h-0"
                onClick={() =>
                  startTransition(() => {
                    const cycle = getSiblingReportCycle(dates.from, "next");
                    setFromDate(cycle.from);
                    setToDate(cycle.to);
                  })
                }
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            }
          />
        </div>
      </form>

      {/* PLACEHOLDER */}
      {!selectGroup && (
        <div className="min-h-[50vh] flex flex-col items-center justify-center text-center gap-3">
          <h2 className="font-sans text-2xl font-semibold">
            Group Report
          </h2>
          <p className="text-base-content/70">
            Select a group and date range to view statistics.
          </p>
        </div>
      )}

      {/* REPORT CONTENT */}
      {selectGroup && (
        <div className="mt-1 grid grid-cols-1 gap-8">
          {!hasDates ? (
            <p className="text-center py-20">Select both a from and a to date.</p>
          ) : isLoading ? (
            <div className="flex justify-center py-20">
              <span className="loading loading-spinner loading-lg" />
            </div>
          ) : data.error ? (
            <p role="alert" className="text-center py-20 text-error">{data.error}</p>
          ) : (
            <>
              <section className="card bg-base-100 dark:bg-[#222426] border dark:border-none rounded-2xl p-2">
                <h3 className="font-sans text-lg mb-2 text-center font-bold uppercase">
                  Transcriber Performance
                </h3>
                <TranscriberReportTable
                  usersStatistic={data.users}
                  payCategory={
                    groups.find((g) => String(g.id) === String(selectGroup))
                      ?.pay_category
                  }
                />
              </section>

              <section className="card bg-base-100 dark:bg-[#222426] border dark:border-none rounded-2xl p-2">
                <h3 className="font-sans text-lg mb-2 text-center font-bold uppercase">
                  Reviewer Evaluation
                </h3>
                <ReviewerReportTable
                  reviewersStatistic={data.reviewers}
                  teamEarnings={
                    selectGroup && data.users ? calculatePay(
                      groups.find((g) => String(g.id) === String(selectGroup))?.pay_category,
                      data.users?.reduce((a, b) => a + b.reviewedInMin, 0) || 0,
                      data.users?.reduce((a, b) => a + b.trashedInMin, 0) || 0,
                      data.users?.reduce((a, b) => a + b.syllableCount, 0) || 0,
                      data.users?.reduce((a, b) => a + (b.noReviewed || 0), 0) || 0,
                      data.users?.reduce((a, b) => a + b.transcriberSyllableCount, 0) || 0
                    ) : 0
                  }
                />
              </section>

              <section className="card bg-base-100 dark:bg-[#222426] border dark:border-none rounded-2xl p-2">
                <h3 className="font-sans text-lg mb-2 text-center font-bold uppercase">
                  Final Reviewer Evaluation
                </h3>
                <FinalReviewerTable
                  finalReviewersStatistic={data.finalReviewers}
                />
              </section>
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default GroupReport;
