import React from 'react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  Cell,
  PieChart,
  Pie,
} from 'recharts';

export type AnalyticsTab = 'VELOCITY' | 'STATUS' | 'PRIORITY';

export interface VelocityDatum {
  name: string;
  count: number;
  color: string;
}

export interface StatusPieDatum {
  name: string;
  value: number;
  color: string;
}

export interface PriorityDatum {
  level: string;
  label: string;
  count: number;
  color: string;
  barColor: string;
  percent: number;
}

interface DashboardChartsProps {
  analyticsTab: AnalyticsTab;
  velocityChartData: VelocityDatum[];
  statusPieData: StatusPieDatum[];
  priorityData: PriorityDatum[];
}

export const DashboardCharts: React.FC<DashboardChartsProps> = ({
  analyticsTab,
  velocityChartData,
  statusPieData,
  priorityData,
}) => {
  if (analyticsTab === 'VELOCITY') {
    return (
      <div className="h-64 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={velocityChartData} margin={{ top: 15, right: 10, left: -20, bottom: 0 }}>
            <XAxis
              dataKey="name"
              tick={{ fontSize: 11, fill: '#64748b' }}
              axisLine={{ stroke: '#e2e8f0' }}
              tickLine={false}
            />
            <YAxis
              allowDecimals={false}
              tick={{ fontSize: 11, fill: '#64748b' }}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              content={({ active, payload }) => {
                if (active && payload && payload.length) {
                  const data = payload[0].payload;
                  return (
                    <div className="bg-slate-900 text-white px-3 py-2 rounded-xl text-xs shadow-xl border border-slate-700">
                      <p className="font-semibold">{data.name}</p>
                      <p className="text-primary-300 mt-0.5">{data.count} tasks</p>
                    </div>
                  );
                }
                return null;
              }}
            />
            <Bar dataKey="count" radius={[8, 8, 0, 0]} maxBarSize={48}>
              {velocityChartData.map((entry, index) => (
                <Cell key={`cell-${index}`} fill={entry.color} />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
    );
  }

  if (analyticsTab === 'STATUS') {
    return (
      <div className="h-64 w-full flex flex-col sm:flex-row items-center justify-around">
        <div className="h-56 w-56">
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie
                data={statusPieData}
                dataKey="value"
                nameKey="name"
                cx="50%"
                cy="50%"
                innerRadius={50}
                outerRadius={75}
                paddingAngle={4}
              >
                {statusPieData.map((entry, index) => (
                  <Cell key={`pie-cell-${index}`} fill={entry.color} />
                ))}
              </Pie>
              <Tooltip />
            </PieChart>
          </ResponsiveContainer>
        </div>
        <div className="space-y-2.5 text-xs">
          {statusPieData.map((item, idx) => (
            <div key={idx} className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: item.color }} />
              <span className="font-medium text-slate-700 dark:text-slate-300">{item.name}:</span>
              <span className="font-bold text-slate-900 dark:text-white">{item.value} tasks</span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="h-64 w-full flex flex-col justify-center space-y-4 px-2 sm:px-6">
      {priorityData.map((p) => (
        <div key={p.level} className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
              <span className={`w-2.5 h-2.5 rounded-full ${p.color}`} />
              {p.label}
            </span>
            <span className="text-slate-500 font-mono">
              {p.count} tasks ({p.percent}%)
            </span>
          </div>
          <div className="w-full h-2.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-500 ${p.color}`}
              style={{ width: `${Math.max(p.percent, p.count > 0 ? 4 : 0)}%` }}
            />
          </div>
        </div>
      ))}
    </div>
  );
};

export default DashboardCharts;
