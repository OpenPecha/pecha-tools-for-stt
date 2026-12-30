"use client";
import React, { useEffect, useMemo, useState, useRef } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useQueryState, parseAsString, parseAsBoolean } from "nuqs";

import Select from "@/components/Select";
import DateInput from "@/components/DateInput";
import TranscriberReportTable from "../group/TranscriberReportTable";
import ReviewerReportTable from "../group/ReviewerReportTable";
import FinalReviewerTable from "../group/FinalReviewerTable";
import { getCurrentReportCycle, getSiblingReportCycle } from "@/utils/report-date-utils";
import DepartmentTotal from "./DepartmentTotal";
import { calculatePay } from "@/lib/calculatePay";

/* =====================================================
   SAFE MERGE HELPER
===================================================== */
const mergeByGroupId = (prev, incoming) => {
  const next = { ...prev };
  Object.entries(incoming || {}).forEach(([groupId, value]) => {
    next[String(groupId)] = value;
  });
  return next;
};

const DepartmentReport = ({ departments }) => {
  const [selectDepartment, setSelectDepartment] = useQueryState("dept", parseAsString.withDefault(""));
  const [fromDate, setFromDate] = useQueryState("from", parseAsString.withDefault(""));
  const [toDate, setToDate] = useQueryState("to", parseAsString.withDefault(""));
  const [activeGroupId, setActiveGroupId] = useQueryState("grp", parseAsString.withDefault(""));
  const [showDeptTotals, setShowDeptTotals] = useQueryState("showTotals", parseAsBoolean.withDefault(false));

  const [deptTotalsLoaded, setDeptTotalsLoaded] = useState(false);
  const [deptTotalsLoading, setDeptTotalsLoading] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  // [Reason] Show failed loads as errors instead of zero pay; retry count lets the button re-run a failed load
  const [groupError, setGroupError] = useState("");
  const [deptTotalsError, setDeptTotalsError] = useState("");
  const [deptTotalsRetry, setDeptTotalsRetry] = useState(0);

  const [usersStatistic, setUsersStatistic] = useState({});
  const [reviewersStatistic, setReviewersStatistic] = useState({});
  const [finalReviewersStatistic, setFinalReviewersStatistic] = useState({});

  // [Reason] Actually memoize the dates object so its identity is stable across renders, preventing effects that depend on it from re-running every render.
  const dates = useMemo(() => ({ from: fromDate, to: toDate }), [fromDate, toDate]);

  /* ================= INIT DATES ================= */
  useEffect(() => {
    if (!fromDate && !toDate) {
      const cycle = getCurrentReportCycle();
      setFromDate(cycle.from);
      setToDate(cycle.to);
    }
  }, [fromDate, toDate, setFromDate, setToDate]);

  /* ================= GROUPS ================= */
  const groups = useMemo(() => {
    if (!selectDepartment) return [];
    return (
      departments.find(
        (d) => d.id === parseInt(selectDepartment)
      )?.groups || []
    );
  }, [selectDepartment, departments]);

  const prevDeptRef = useRef(selectDepartment);

  /* 
     Effect: Handle Department Change 
     - Reset stats
     - Switch to first group of new department
  */
  useEffect(() => {
    if (!selectDepartment) return;

    if (prevDeptRef.current !== selectDepartment) {
      // Dept actually changed (not initial load)
      setUsersStatistic({});
      setReviewersStatistic({});
      setFinalReviewersStatistic({});
      setDeptTotalsLoaded(false);
      setShowDeptTotals(false);

      if (groups.length > 0) {
        setActiveGroupId(String(groups[0].id));
      } else {
        setActiveGroupId("");
      }
      prevDeptRef.current = selectDepartment;
    }
    // [Reason] Include the (stable) nuqs setters used inside the effect to satisfy exhaustive-deps without altering behavior.
  }, [selectDepartment, groups, setActiveGroupId, setShowDeptTotals]);

  /* 
     Effect: Default Group Selection
     - If we have a department but no active group (and not showing totals), 
       set the first group as active.
  */
  useEffect(() => {
    if (selectDepartment && groups.length > 0 && !activeGroupId && !showDeptTotals) {
      setActiveGroupId(String(groups[0].id));
    }
    // [Reason] Include the (stable) nuqs setter used inside the effect to satisfy exhaustive-deps without altering behavior.
  }, [selectDepartment, groups, activeGroupId, showDeptTotals, setActiveGroupId]);

  /* 
     Effect: Handle Date Change 
     - Reset stats to force refetch
  */
  useEffect(() => {
    setUsersStatistic({});
    setReviewersStatistic({});
    setFinalReviewersStatistic({});
    setDeptTotalsLoaded(false);
  }, [dates.from, dates.to]);

  /* ================= FETCH GROUP ================= */
  useEffect(() => {
    // Only fetch group data if we are NOT showing dept totals and have an active group
    if (showDeptTotals || !activeGroupId) return;
    // [Reason] The API needs both dates, so wait for them instead of flashing an error on first load
    if (!dates.from || !dates.to) return;

    const gid = String(activeGroupId);
    const controller = new AbortController();

    async function fetchGroup() {
      setIsLoading(true);
      setGroupError("");
      try {
        const qs = new URLSearchParams({
          groupId: gid,
          ...(dates.from && { from: dates.from }),
          ...(dates.to && { to: dates.to }),
        });

        const res = await fetch(`/api/report/department/group?${qs}`, {
          cache: "no-store",
          signal: controller.signal,
        });

        if (!res.ok) throw new Error("Failed to fetch");

        const data = await res.json();

        if (!controller.signal.aborted) {
          setUsersStatistic((p) => ({
            ...p,
            [gid]: data.users || [],
          }));
          setReviewersStatistic((p) => ({
            ...p,
            [gid]: data.reviewers || [],
          }));
          setFinalReviewersStatistic((p) => ({
            ...p,
            [gid]: data.finalReviewers || [],
          }));
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error("Failed to fetch group data:", error);
          setGroupError("Could not load this report. Please reload the page to try again.");
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    }

    fetchGroup();
    return () => controller.abort();
  }, [activeGroupId, dates.from, dates.to, showDeptTotals]); // Primative dependencies

  /* ================= DEPARTMENT TOTAL ================= */
  // [Reason] The button only switches view; the effect below owns loading so it can be cancelled
  const handleLoadDepartmentTotals = () => {
    if (!selectDepartment) return;
    setShowDeptTotals(true);
    setActiveGroupId("");
    if (deptTotalsError) setDeptTotalsRetry((n) => n + 1);
  };

  // [Reason] Load one group at a time to limit server load; changing department, dates or view cancels the rest
  useEffect(() => {
    if (!showDeptTotals || !selectDepartment || deptTotalsLoaded) return;
    if (!dates.from || !dates.to) return;

    const controller = new AbortController();

    async function loadTotals() {
      setDeptTotalsLoading(true);
      setDeptTotalsError("");
      const users = {};
      const reviewers = {};
      const finalReviewers = {};

      try {
        for (const group of groups) {
          const gid = String(group.id);
          const qs = new URLSearchParams({
            groupId: gid,
            from: dates.from,
            to: dates.to,
          });
          const res = await fetch(`/api/report/department/group?${qs}`, {
            cache: "no-store",
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`Failed to fetch group ${gid}`);
          const data = await res.json();
          users[gid] = data.users || [];
          reviewers[gid] = data.reviewers || [];
          finalReviewers[gid] = data.finalReviewers || [];
        }
        if (controller.signal.aborted) return;

        // [Reason] Publish only when every group has loaded, so a partial total is never shown
        setUsersStatistic((p) => mergeByGroupId(p, users));
        setReviewersStatistic((p) => mergeByGroupId(p, reviewers));
        setFinalReviewersStatistic((p) => mergeByGroupId(p, finalReviewers));
        setDeptTotalsLoaded(true);
      } catch (error) {
        if (controller.signal.aborted) return;
        console.error("Failed to load department totals:", error);
        setDeptTotalsError("Could not load department totals. Click Show Department Totals to try again.");
      } finally {
        if (!controller.signal.aborted) setDeptTotalsLoading(false);
      }
    }

    loadTotals();
    return () => {
      controller.abort();
      // [Reason] A cancelled load must not leave the button disabled
      setDeptTotalsLoading(false);
    };
  }, [showDeptTotals, selectDepartment, deptTotalsLoaded, groups, dates.from, dates.to, deptTotalsRetry]);

  const activeGroup = groups.find(
    (g) => String(g.id) === activeGroupId
  );

  /* ================= RENDER ================= */
  return (
    <div className="w-full px-4 pb-20 font-sans">
      {/* FILTER BAR */}
      <form className="sticky top-0 z-30 bg-white dark:bg-neutral-900 border-b border-neutral-200 dark:border-neutral-800 py-2 flex flex-wrap gap-4 justify-between items-end">
        <Select
          title="department_id"
          label="Department"
          options={departments}
          selectedOption={selectDepartment}
          handleOptionChange={(e) =>
            setSelectDepartment(e.target.value)
          }
        />

        {/* DATES WITH LABELED ARROWS */}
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
                className="btn btn-xs btn-square   h-5 w-5 min-h-0"
                onClick={() => {
                  const cycle = getSiblingReportCycle(dates.from, "prev");
                  setFromDate(cycle.from);
                  setToDate(cycle.to);
                }}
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
                onClick={() => {
                  const cycle = getSiblingReportCycle(dates.from, "next");
                  setFromDate(cycle.from);
                  setToDate(cycle.to);
                }}
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            }
          />
        </div>
      </form>

      {/* PLACEHOLDER (MATCH GROUP REPORT) */}
      {!selectDepartment && (
        <div className="min-h-[50vh] flex flex-col items-center justify-center text-center gap-3">
          <h2 className="font-sans text-2xl font-semibold">
            Department Report
          </h2>
          <p className="text-base-content/70">
            Select a department to view statistics.
          </p>
        </div>
      )}

      {selectDepartment && (
        <div className="flex justify-between items-center mt-2 mb-2 gap-4">
          <div className="flex flex-wrap gap-1 bg-base-200 p-1 rounded-md">
            {groups.map((g) => (
              <button
                key={g.id}
                className={`btn btn-xs ${!showDeptTotals && String(g.id) === activeGroupId
                  ? "bg-[#0078D7] text-white hover:bg-[#0063b1]"
                  : "btn-ghost"
                  }`}
                onClick={() => {
                  setActiveGroupId(String(g.id));
                  setShowDeptTotals(false);
                }}
              >
                {g.name}
              </button>
            ))}
          </div>

          <button
            className={`btn btn-sm ${showDeptTotals ? "bg-[#0078D7] text-white hover:bg-[#0063b1]" : "hover:brightness-70"}`}
            onClick={handleLoadDepartmentTotals}
            disabled={deptTotalsLoading}
          >
            {deptTotalsLoading
              ? "Loading..."
              : "Show Department Totals"}
          </button>
        </div>
      )}

      {/* TABLES: Show ONLY if NOT in Dept View */}
      {!showDeptTotals && activeGroup && (
        <div className="mt-1 grid grid-cols-1 gap-8">
          {isLoading ? (
            <div className="flex justify-center py-20">
              <span className="loading loading-spinner loading-lg" />
            </div>
          ) : groupError ? (
            <p role="alert" className="text-center py-20 text-error">{groupError}</p>
          ) : (
            <>
              <section className="card bg-base-100 dark:bg-[#222426] border dark:border-none rounded-2xl p-2">
                <h3 className="font-sans text-lg mb-2 text-center font-bold uppercase">
                  Transcriber Performance
                </h3>
                <TranscriberReportTable
                  usersStatistic={usersStatistic[activeGroup.id] || []}
                  payCategory={activeGroup.pay_category}
                />
              </section>

              <section className="card bg-base-100 dark:bg-[#222426] border dark:border-none rounded-2xl p-2">
                <h3 className="font-sans text-lg mb-2 text-center font-bold uppercase">
                  Reviewer Evaluation
                </h3>
                <ReviewerReportTable
                  reviewersStatistic={
                    reviewersStatistic[activeGroup.id] || []
                  }
                  teamEarnings={
                    activeGroup && usersStatistic[activeGroup.id] ? calculatePay(
                      activeGroup.pay_category,
                      usersStatistic[activeGroup.id]?.reduce((a, b) => a + b.reviewedInMin, 0) || 0,
                      usersStatistic[activeGroup.id]?.reduce((a, b) => a + b.trashedInMin, 0) || 0,
                      usersStatistic[activeGroup.id]?.reduce((a, b) => a + b.syllableCount, 0) || 0,
                      usersStatistic[activeGroup.id]?.reduce((a, b) => a + (b.noReviewed || 0), 0) || 0,
                      usersStatistic[activeGroup.id]?.reduce((a, b) => a + b.transcriberSyllableCount, 0) || 0
                    ) : 0
                  }
                />
              </section>

              <section className="card bg-base-100 dark:bg-[#222426] border dark:border-none rounded-2xl p-2">
                <h3 className="font-sans text-lg mb-2 text-center font-bold uppercase">
                  Final Reviewer Evaluation
                </h3>
                <FinalReviewerTable
                  finalReviewersStatistic={
                    finalReviewersStatistic[activeGroup.id] || []
                  }
                />
              </section>
            </>
          )}
        </div>
      )}

      {/* DEPT TOTALS: Show ONLY if in Dept View */}
      {showDeptTotals && deptTotalsError && (
        <p role="alert" className="text-center py-20 text-error">{deptTotalsError}</p>
      )}
      {showDeptTotals && deptTotalsLoaded && (
        <section className="mt-8 card bg-base-100 dark:bg-[#222426] border dark:border-none rounded-2xl p-2">
          <h3 className="font-sans text-xl mb-3 text-center font-bold uppercase">
            Department Total
          </h3>
          <DepartmentTotal usersStatistic={usersStatistic} />
        </section>
      )}
    </div>
  );
};

export default DepartmentReport;
