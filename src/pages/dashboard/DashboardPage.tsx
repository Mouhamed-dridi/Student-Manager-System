import { useEffect, useState } from "react";
import {
  CalendarCheck,
  GraduationCap,
  Users,
  Wallet,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataError, DataLoading } from "@/components/DataState";
import CustomizeWidgetsDialog from "@/components/dashboard/CustomizeWidgetsDialog";
import { DashboardWidgetStat } from "@/components/dashboard/DashboardWidgets";
import PersonalizeDashboardButton from "@/components/dashboard/PersonalizeDashboardButton";
import { errorMessage, getCachedSettings, getDashboardStats, getSettings, type DashboardStats } from "@/lib/api";
import {
  dashboardWidgetsKey,
  loadWidgetPrefs,
  saveWidgetPrefs,
  widgetStatGridClass,
} from "@/lib/dashboardWidgets";
import { DEFAULT_CURRENCY, formatMoney } from "@/pages/pay/paymentTypes";
import { cn } from "@/lib/utils";
import {
  OPERATOR_WIDGETS,
  type OperatorWidgetPrefs,
} from "./dashboardWidgets";
import { useT } from "@/lib/i18n";

const CHART_COLORS = [
  "#2563eb",
  "#16a34a",
  "#f59e0b",
  "#ef4444",
  "#8b5cf6",
  "#06b6d4",
];

const OPERATOR_KEY = dashboardWidgetsKey("operator");

export default function DashboardPage() {
  const t = useT();
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [currency, setCurrency] = useState(
    () => getCachedSettings().currency?.trim() || DEFAULT_CURRENCY,
  );
  const [error, setError] = useState<string | null>(null);
  // Which cards/charts are visible; persisted per browser (src/lib/dashboardWidgets.ts).
  const [widgets, setWidgets] = useState<OperatorWidgetPrefs>(() =>
    loadWidgetPrefs(OPERATOR_KEY, OPERATOR_WIDGETS),
  );
  const [customizeOpen, setCustomizeOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getDashboardStats()
      .then((next) => {
        if (!cancelled) setStats(next);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      });
    // Currency is a center setting; the cached value paints instantly and this
    // read keeps the dashboard in step with the Payments view after a Save.
    getSettings()
      .then((settings) => {
        if (!cancelled) {
          setCurrency(settings.currency?.trim() || DEFAULT_CURRENCY);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) return <DataError message={error} />;
  if (!stats)
    return <DataLoading label={t("Loading dashboard…")} />;

  const kpiCount = [
    widgets.activeStudents,
    widgets.teachers,
    widgets.attendanceRate,
    widgets.revenueThisMonth,
  ].filter(Boolean).length;
  const bothRevenueCharts =
    widgets.revenuePaidChart && widgets.revenuePlanChart;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-semibold">{t("Dashboard")}</h2>
        <PersonalizeDashboardButton onClick={() => setCustomizeOpen(true)} />
      </div>

      {kpiCount > 0 && (
        <div className={cn("grid gap-4", widgetStatGridClass(kpiCount))}>
          {widgets.activeStudents && (
            <DashboardWidgetStat
              icon={Users}
              label={t("Active Students")}
              value={String(stats.studentCount)}
              hint={t("Students available for login")}
            />
          )}
          {widgets.teachers && (
            <DashboardWidgetStat
              icon={GraduationCap}
              label={t("Teachers")}
              value={String(stats.teacherCount)}
              hint={t("Active teaching staff")}
            />
          )}
          {widgets.attendanceRate && (
            <DashboardWidgetStat
              icon={CalendarCheck}
              label={t("Attendance Rate")}
              value={`${stats.attendanceRate.toFixed(1)}%`}
              hint={t("Presence density, last 30 days")}
            />
          )}
          {widgets.revenueThisMonth && (
            <DashboardWidgetStat
              icon={Wallet}
              label={t("Revenue This Month")}
              value={formatMoney(stats.monthlyRevenue, currency)}
              hint={t("{amount} pending", {
                amount: formatMoney(stats.pendingAmount, currency),
              })}
            />
          )}
        </div>
      )}

      <div
        className={cn(
          "grid grid-cols-1 gap-4",
          bothRevenueCharts && "lg:grid-cols-2",
        )}
      >
        {widgets.revenuePaidChart && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                {t("Revenue — Paid (6 months)")}
              </CardTitle>
            </CardHeader>
            <CardContent className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart
                  data={stats.revenueByMonth}
                  margin={{ top: 8, right: 16, bottom: 8, left: 0 }}
                >
                  <CartesianGrid
                    strokeDasharray="3 3"
                    stroke="currentColor"
                    opacity={0.15}
                  />
                  <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                  <YAxis tick={{ fontSize: 12 }} />
                  <Tooltip
                    formatter={(value) => formatMoney(Number(value), currency)}
                  />
                  <Line
                    type="monotone"
                    dataKey="amount"
                    stroke={CHART_COLORS[0]}
                    strokeWidth={2}
                    dot={{ r: 3 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>
        )}

        {widgets.revenuePlanChart && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t("Revenue by Plan")}</CardTitle>
            </CardHeader>
            <CardContent className="h-72">
              {stats.revenueByPlan.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t("No paid payments yet.")}
                </p>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={stats.revenueByPlan}
                      dataKey="value"
                      nameKey="name"
                      cx="50%"
                      cy="50%"
                      innerRadius={50}
                      outerRadius={90}
                      label
                    >
                      {stats.revenueByPlan.map((entry, index) => (
                        <Cell
                          key={entry.name}
                          fill={CHART_COLORS[index % CHART_COLORS.length]}
                        />
                      ))}
                    </Pie>
                    <Tooltip
                      formatter={(value) =>
                        formatMoney(Number(value), currency)
                      }
                    />
                    <Legend />
                  </PieChart>
                </ResponsiveContainer>
              )}
            </CardContent>
          </Card>
        )}

        <Card className={cn(bothRevenueCharts && "lg:col-span-2")}>
          <CardHeader>
            <CardTitle className="text-base">{t("Students by Program")}</CardTitle>
          </CardHeader>
          <CardContent className="h-72">
            {stats.studentsByProgram.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t("No enrolled students yet.")}
              </p>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={stats.studentsByProgram}
                  margin={{ top: 8, right: 16, bottom: 8, left: 0 }}
                >
                  <CartesianGrid
                    strokeDasharray="3 3"
                    stroke="currentColor"
                    opacity={0.15}
                  />
                  <XAxis dataKey="program" tick={{ fontSize: 12 }} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 12 }} />
                  <Tooltip />
                  <Bar
                    dataKey="count"
                    name={t("Students")}
                    fill={CHART_COLORS[0]}
                    radius={[4, 4, 0, 0]}
                  />
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>
      </div>

      <CustomizeWidgetsDialog
        open={customizeOpen}
        widgets={OPERATOR_WIDGETS}
        preferences={widgets}
        onOpenChange={setCustomizeOpen}
        onSave={(next) => {
          setWidgets(next);
          saveWidgetPrefs(OPERATOR_KEY, next);
        }}
      />
    </div>
  );
}
