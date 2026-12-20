"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Area, Bar, ComposedChart, LabelList, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { BarShapeProps } from "recharts";
import { ChevronLeft, ChevronRight } from "lucide-react";
import * as LanguagesHelper from "@/scripts/languages/languages-helper";
import { WeatherServiceClient } from "@/services/open-meteo/client";
import {
    OpenMeteoDayParameters,
    OpenMeteoDayResponse,
    OpenMeteoForecastParameters,
    OpenMeteoForecastResponse,
} from "@/services/open-meteo/types";
import { OpenMeteoHelper } from "@/scripts/helpers/open-meteo";
import { DayNormalized, ForecastNormalized, OpenMeteoDay, OpenMeteoForecast } from "@/scripts/types/open-meteo";
import { FormattingHelper } from "@/scripts/helpers/formatting";
import { Session } from "@/scripts/types/session";
import { WEATHER_ICONS_UNKNOWN } from "@/scripts/constants/open-meteo";
import ModalLoading from "@/components/modal-loading/modal-loading";
import ModalMessage from "@/components/modal-message/modal-message";
import ModalDay from "@/components/modal-day/modal-day";

const CALENDAR_ROWS = 6;
const CALENDAR_CELLS = CALENDAR_ROWS * 7;
const CLICKABLE_FORECAST_DAYS = 16;

interface ClientProperties
{
    session: Session;
    forecastStart: string;
    forecastEnd: string;
}

interface CalendarCell
{
    key: string;
    empty: boolean;
    date?: string;
    dayNumber?: number;
    forecast?: ForecastNormalized;
}

interface CalendarChartRow
{
    label: string;
    date: string;
    weekdayLine: string;
    dateLine: string;
    icon: string;
    columnAnchor: number;
    tempMin: number;
    tempMax: number;
    tempRange: [number, number];
    isCurrent: boolean;
}

function WeekStartsOn(locale: string): number
{
    return locale.startsWith("fr") ? 1 : 0;
}

function WeekdayLabels(locale: string, weekStartsOn: number): string[]
{
    const labels: string[] = [];
    const sunday = new Date("2024-01-07T12:00:00");

    for (let i = 0; i < 7; i++)
    {
        const day = new Date(sunday);

        day.setDate(sunday.getDate() + ((weekStartsOn + i) % 7));

        const label = day.toLocaleDateString(locale, { weekday: "long" });

        labels.push(label.length > 0 ? label[0]!.toUpperCase() + label.slice(1) : label);
    }

    return labels;
}

function HasUsableForecast(item: ForecastNormalized): boolean
{
    return (
        item.icon !== WEATHER_ICONS_UNKNOWN &&
        Number.isFinite(item.tempMax) &&
        Number.isFinite(item.tempMin)
    );
}

function TrimTrailingEmptyRows(cells: CalendarCell[]): CalendarCell[]
{
    let end = cells.length;

    while (end >= 7)
    {
        const row = cells.slice(end - 7, end);
        const hasForecast = row.some((cell) => !!cell.forecast);

        if (hasForecast)
        {
            break;
        }

        end -= 7;
    }

    return cells.slice(0, end);
}

function BuildCells(
    todayIso: string,
    forecastByDate: Map<string, ForecastNormalized>,
    weekStartsOn: number,
): CalendarCell[]
{
    const today = new Date(`${todayIso}T12:00:00`);
    const offset = (today.getDay() - weekStartsOn + 7) % 7;
    const start = new Date(today);

    start.setDate(today.getDate() - offset);

    const cells: CalendarCell[] = [];

    for (let i = 0; i < CALENDAR_CELLS; i++)
    {
        const cursor = new Date(start);

        cursor.setDate(start.getDate() + i);

        const date = FormattingHelper.IsoDateLocal(cursor);
        const past = date < todayIso;
        const forecast = past ? undefined : forecastByDate.get(date);

        cells.push({
            key: date,
            empty: false,
            date,
            dayNumber: cursor.getDate(),
            forecast: forecast && HasUsableForecast(forecast) ? forecast : undefined,
        });
    }

    return TrimTrailingEmptyRows(cells);
}

const CalendarColumnShape = (props: BarShapeProps) =>
{
    const { x, width, payload, parentViewBox } = props;
    const pb = parentViewBox;

    if (pb == null || typeof x !== "number" || !payload)
    {
        return null;
    }

    const row = payload as CalendarChartRow;
    const innerW = Math.max(0, width);
    const innerX = x;
    const cx = innerX + innerW / 2;
    const weekdayY = pb.y + 20;
    const dateY = pb.y + 38;
    const iconY = pb.y + pb.height - 24;

    return (
        <g className={row.isCurrent ? "chart-hourly-column current" : "chart-hourly-column"}>
            <rect
                x={innerX}
                y={pb.y}
                width={innerW}
                height={pb.height}
                rx={10}
                ry={10}
                fill={row.isCurrent ? "#efefef" : "url(#calendarColumnWash)"}
                stroke="#e2e8f0"
                strokeWidth={1}
            />
            <text
                x={cx}
                y={weekdayY}
                textAnchor="middle"
                dominantBaseline="middle"
                fill="#333333"
                fontSize={12}
                fontWeight={600}
            >
                {row.weekdayLine}
            </text>
            <text
                x={cx}
                y={dateY}
                textAnchor="middle"
                dominantBaseline="middle"
                fill="#94a3b8"
                fontSize={11}
            >
                {row.dateLine}
            </text>
            <image
                href={row.icon}
                x={cx - 16}
                y={iconY - 16}
                width={28}
                height={28}
                preserveAspectRatio="xMidYMid meet"
                aria-hidden
            />
        </g>
    );
};

export default function Client({ session, forecastStart, forecastEnd }: ClientProperties)
{
    LanguagesHelper.Initialize(session.language.code);

    const locale = session.user.locale;
    const tempUnitSuffix = session.user.unit === "imperial" ? "F" : "C";
    const weekStartsOn = WeekStartsOn(locale);
    const weekdayLabels = useMemo(() => WeekdayLabels(locale, weekStartsOn), [locale, weekStartsOn]);
    const [forecast, setForecast] = useState<ForecastNormalized[] | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [dayModalOpen, setDayModalOpen] = useState(false);
    const [dayModalLoading, setDayModalLoading] = useState(false);
    const [dayModalError, setDayModalError] = useState<string | null>(null);
    const [dayModalDay, setDayModalDay] = useState<ForecastNormalized | null>(null);
    const [dayModalForecast, setDayModalForecast] = useState<DayNormalized | null>(null);
    const pageLoadedRef = useRef(false);
    const chartScrollRef = useRef<HTMLDivElement>(null);
    const [chartNeedsHorizontalScroll, setChartNeedsHorizontalScroll] = useState(false);
    const todayIso = FormattingHelper.IsoDateLocal(new Date());
    const clickableEndIso = useMemo(() =>
    {
        const end = new Date(`${todayIso}T12:00:00`);

        end.setDate(end.getDate() + (CLICKABLE_FORECAST_DAYS - 1));

        return FormattingHelper.IsoDateLocal(end);
    }, [todayIso]);

    const refreshChartScrollHints = useCallback(() =>
    {
        const el = chartScrollRef.current;

        if (!el)
        {
            setChartNeedsHorizontalScroll(false);

            return;
        }

        const { clientWidth, scrollWidth } = el;
        const epsilon = 2;

        setChartNeedsHorizontalScroll(scrollWidth > clientWidth + epsilon);
    }, []);

    const chartScrollByPage = useCallback((direction: -1 | 1) =>
    {
        const el = chartScrollRef.current;

        if (!el)
        {
            return;
        }

        const instant =
            typeof window !== "undefined" &&
            window.matchMedia("(prefers-reduced-motion: reduce)").matches;

        const behavior: ScrollBehavior = instant ? "auto" : "smooth";
        const epsilon = 2;

        if (direction === -1 && el.scrollLeft <= epsilon)
        {
            el.scrollTo({
                left: el.scrollWidth - el.clientWidth,
                behavior,
            });

            return;
        }

        if (direction === 1 && el.scrollLeft + el.clientWidth >= el.scrollWidth - epsilon)
        {
            el.scrollTo({ left: 0, behavior });

            return;
        }

        const delta = Math.max(120, Math.round(el.clientWidth * 0.85)) * direction;

        el.scrollBy({ left: delta, behavior });
    }, []);

    useEffect(() =>
    {
        if (pageLoadedRef.current)
        {
            return;
        }

        pageLoadedRef.current = true;

        void ForecastLoad();
    }, []);

    const ForecastLoad = async () =>
    {
        setLoading(true);
        setError(null);

        const parametersForecast: OpenMeteoForecastParameters =
        {
            session: session,
            dateStart: forecastStart,
            dateEnd: forecastEnd,
        };

        const responseForecast: OpenMeteoForecastResponse = await WeatherServiceClient.Forecast(parametersForecast);

        if (responseForecast.success && responseForecast.data)
        {
            const data: OpenMeteoForecast = responseForecast.data;
            const forecastNormalize: ForecastNormalized[] = OpenMeteoHelper.ForecastNormalize(session, data);

            setForecast(forecastNormalize);
        }
        else
        {
            setForecast(null);

            const message = responseForecast.message?.trim();

            setError(message ? message : LanguagesHelper.Caption("CouldNotLoadForecast"));
        }

        setLoading(false);
    };

    const OpenDayModal = async (item: ForecastNormalized) =>
    {
        setDayModalOpen(true);
        setDayModalLoading(true);
        setDayModalError(null);
        setDayModalForecast(null);
        setDayModalDay(item);

        const parametersDay: OpenMeteoDayParameters =
        {
            session: session,
            date: item.date,
        };

        const responseDay: OpenMeteoDayResponse = await WeatherServiceClient.Day(parametersDay);

        if (responseDay.success && responseDay.data)
        {
            const data: OpenMeteoDay = responseDay.data;
            const dayForecast: DayNormalized | null = OpenMeteoHelper.DayNormalize(session, data);

            if (dayForecast)
            {
                setDayModalForecast(dayForecast);
            }
            else
            {
                setDayModalError(LanguagesHelper.Caption("CouldNotLoadWeather"));
            }
        }
        else
        {
            const message = responseDay.message?.trim();

            setDayModalError(message ? message : LanguagesHelper.Caption("CouldNotLoadWeather"));
        }

        setDayModalLoading(false);
    };

    const forecastByDate = useMemo(() =>
    {
        const map = new Map<string, ForecastNormalized>();

        for (const item of forecast ?? [])
        {
            map.set(item.date, item);
        }

        return map;
    }, [forecast]);

    const cells = useMemo(
        () => BuildCells(todayIso, forecastByDate, weekStartsOn),
        [todayIso, forecastByDate, weekStartsOn],
    );

    const chartData: CalendarChartRow[] = useMemo(
        () =>
            (forecast ?? [])
                .filter((item) => item.date >= forecastStart && item.date <= forecastEnd && HasUsableForecast(item))
                .map((item) =>
                {
                    const d = new Date(`${item.date}T12:00:00`);

                    return {
                        label: d.toLocaleDateString(locale,
                        {
                            weekday: "short",
                            month: "short",
                            day: "numeric",
                        }),
                        date: item.date,
                        weekdayLine: d
                            .toLocaleDateString(locale, { weekday: "short" })
                            .replace(/\.$/, "")
                            .toLocaleUpperCase(locale),
                        dateLine: d.toLocaleDateString(locale,
                        {
                            month: "short",
                            day: "numeric",
                        }),
                        icon: item.icon,
                        columnAnchor: 1,
                        tempMin: item.tempMin,
                        tempMax: item.tempMax,
                        tempRange: [item.tempMin, item.tempMax],
                        isCurrent: item.date === todayIso,
                    };
                }),
        [forecast, forecastStart, forecastEnd, locale, todayIso],
    );

    const temperatureYDomain = useMemo((): [number, number] =>
    {
        if (chartData.length === 0)
        {
            return [0, 1];
        }

        const lo = Math.min(...chartData.map((d) => d.tempMin));
        const hi = Math.max(...chartData.map((d) => d.tempMax));
        const span = Math.max(4, hi - lo);
        const bottomPad = Math.min(14, 4 + span * 0.12);

        return [lo - bottomPad, hi + 2];
    }, [chartData]);

    useEffect(() =>
    {
        const el = chartScrollRef.current;

        if (!el)
        {
            return;
        }

        refreshChartScrollHints();

        const onScroll = () =>
        {
            refreshChartScrollHints();
        };

        el.addEventListener("scroll", onScroll, { passive: true });

        const ro = new ResizeObserver(() =>
        {
            refreshChartScrollHints();
        });

        ro.observe(el);

        window.addEventListener("resize", refreshChartScrollHints);

        const t = window.requestAnimationFrame(refreshChartScrollHints);

        return () =>
        {
            el.removeEventListener("scroll", onScroll);
            ro.disconnect();
            window.removeEventListener("resize", refreshChartScrollHints);
            window.cancelAnimationFrame(t);
        };
    }, [chartData, refreshChartScrollHints]);

    return (
        <div className="calendar">
            {loading && (
                <ModalLoading label={LanguagesHelper.Caption("Loading")} />
            )}
            {!loading && error ? (
                <ModalMessage
                    title={LanguagesHelper.Caption("Error")}
                    message={error}
                    closeLabel={LanguagesHelper.Caption("Close")}
                    onClose={() => setError(null)}
                />
            ) : null}
            <ModalDay
                session={session}
                day={dayModalDay}
                dayForecast={dayModalForecast}
                open={dayModalOpen}
                loading={dayModalLoading}
                error={dayModalError}
                onClose={() => setDayModalOpen(false)}
            />
            <section className={`details ${loading || error || cells.length === 0 ? "details-unloaded" : ""}`}>
                {!loading && !error && cells.length > 0 && (
                    <div className="container">
                        <h1 className="head">
                            <span className="label">
                                {LanguagesHelper.Caption("Calendar")}
                            </span>
                        </h1>
                        <div className="board">
                            <div className="weekdays">
                                {weekdayLabels.map((label) => (
                                    <div key={label} className="weekday">
                                        <span className="long">{label}</span>
                                        <span className="short">{label.slice(0, 3)}</span>
                                    </div>
                                ))}
                            </div>
                            <div className="days">
                                {cells.map((cell) =>
                                {
                                    if (!cell.date || cell.dayNumber == null)
                                    {
                                        return <div key={cell.key} className="day empty" aria-hidden />;
                                    }

                                    const isToday = cell.date === todayIso;
                                    const item = cell.forecast;
                                    const isPast = cell.date < todayIso;

                                    if (!item)
                                    {
                                        return (
                                            <div
                                                key={cell.key}
                                                className={`day bare${isPast ? " past" : ""}${isToday ? " today" : ""}`}
                                            >
                                                <span className="number">
                                                    <span className="day-number">{cell.dayNumber}</span>
                                                    <span className="month long">{FormattingHelper.Month(cell.date, locale)}</span>
                                                    <span className="month short">{FormattingHelper.Month(cell.date, locale).slice(0, 3)}</span>
                                                </span>
                                            </div>
                                        );
                                    }

                                    const dayContent = (
                                        <>
                                            <span className="number">
                                                <span className="day-number">{cell.dayNumber}</span>
                                                <span className="month long">{FormattingHelper.Month(cell.date, locale)}</span>
                                                <span className="month short">{FormattingHelper.Month(cell.date, locale).slice(0, 3)}</span>
                                            </span>
                                            <span className="icon">
                                                <img src={item.icon} alt={item.forecast} draggable={false} />
                                            </span>
                                            <span className="temperature">
                                                <span className="high">
                                                    <span className="value">{Math.round(item.tempMax)}</span>
                                                    <span className="symbol">°</span>
                                                    <span className="unit">{tempUnitSuffix}</span>
                                                </span>
                                                <span className="sep">/</span>
                                                <span className="low">
                                                    <span className="value">{Math.round(item.tempMin)}</span>
                                                    <span className="symbol">°</span>
                                                    <span className="unit">{tempUnitSuffix}</span>
                                                </span>
                                            </span>
                                            <span className="blurb" title={item.forecast}>
                                                {item.forecast}
                                            </span>
                                        </>
                                    );

                                    const canOpenDay = cell.date <= clickableEndIso;

                                    if (!canOpenDay)
                                    {
                                        return (
                                            <div
                                                key={cell.key}
                                                className={`day locked${isToday ? " today" : ""}`}
                                            >
                                                {dayContent}
                                            </div>
                                        );
                                    }

                                    return (
                                        <button
                                            key={cell.key}
                                            type="button"
                                            className={`day${isToday ? " today" : ""}`}
                                            onClick={() => void OpenDayModal(item)}
                                        >
                                            {dayContent}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    </div>
                )}
            </section>
            {!loading && !error && chartData.length > 0 && (
                <section className="chart">
                    <div className="container">
                        <div className="wrapper-1" ref={chartScrollRef}>
                            <div
                                className="wrapper-2"
                                style={{ minWidth: `${Math.max(chartData.length, 1) * 3.5}rem` }}
                            >
                                <ResponsiveContainer
                                    width="100%"
                                    height="100%"
                                    minWidth={0}
                                    minHeight={288}
                                    initialDimension={{ width: 400, height: 288 }}
                                >
                                    <ComposedChart
                                        data={chartData}
                                        margin={{
                                            top: 52,
                                            right: 0,
                                            left: 0,
                                            bottom: 4,
                                        }}
                                        barCategoryGap={4}
                                        barGap={0}
                                    >
                                        <defs>
                                            <linearGradient
                                                id="calendarTempBand"
                                                x1="0"
                                                y1="0"
                                                x2="0"
                                                y2="1"
                                            >
                                                <stop
                                                    offset="0%"
                                                    stopColor="#0369a1"
                                                    stopOpacity={0.35}
                                                />
                                                <stop
                                                    offset="100%"
                                                    stopColor="#38bdf8"
                                                    stopOpacity={0.12}
                                                />
                                            </linearGradient>
                                            <linearGradient
                                                id="calendarColumnWash"
                                                x1="0"
                                                y1="0"
                                                x2="0"
                                                y2="1"
                                            >
                                                <stop
                                                    offset="0%"
                                                    stopColor="#ffffff"
                                                    stopOpacity={1}
                                                />
                                                <stop
                                                    offset="55%"
                                                    stopColor="#ffffff"
                                                    stopOpacity={1}
                                                />
                                                <stop
                                                    offset="100%"
                                                    stopColor="#ffffff"
                                                    stopOpacity={1}
                                                />
                                            </linearGradient>
                                        </defs>
                                        <Bar
                                            dataKey="columnAnchor"
                                            fill="transparent"
                                            stroke="none"
                                            isAnimationActive={false}
                                            maxBarSize={999}
                                            shape={CalendarColumnShape}
                                            legendType="none"
                                            zIndex={25}
                                        />
                                        <XAxis
                                            dataKey="date"
                                            type="category"
                                            padding="no-gap"
                                            tickLine={false}
                                            axisLine={false}
                                            interval={0}
                                            tick={false}
                                            height={0}
                                        />
                                        <YAxis
                                            hide
                                            type="number"
                                            domain={temperatureYDomain}
                                        />
                                        <Tooltip
                                            content={({ active, payload, label }) =>
                                            {
                                                if (!active || !payload?.length)
                                                {
                                                    return null;
                                                }

                                                const row = payload[0]?.payload as CalendarChartRow;

                                                if (!row)
                                                {
                                                    return null;
                                                }

                                                return (
                                                    <div className="chart-tooltip">
                                                        <p className="chart-tooltip-title">
                                                            {label}
                                                        </p>
                                                        <p className="chart-tooltip-metric chart-tooltip-metric--spaced">
                                                            {LanguagesHelper.Caption("High")}:{" "}
                                                            <span className="chart-tooltip-value">
                                                                {Math.round(row.tempMax)}°{tempUnitSuffix}
                                                            </span>
                                                        </p>
                                                        <p className="chart-tooltip-metric">
                                                            {LanguagesHelper.Caption("Low")}:{" "}
                                                            <span className="chart-tooltip-value">
                                                                {Math.round(row.tempMin)}°{tempUnitSuffix}
                                                            </span>
                                                        </p>
                                                    </div>
                                                );
                                            }}
                                        />
                                        <Area
                                            type="monotone"
                                            dataKey="tempRange"
                                            stroke="none"
                                            fill="url(#calendarTempBand)"
                                            isAnimationActive={true}
                                            legendType="none"
                                            zIndex={40}
                                        />
                                        <Line
                                            type="monotone"
                                            dataKey="tempMax"
                                            name={LanguagesHelper.Caption("High")}
                                            stroke="#0369a1"
                                            strokeWidth={2}
                                            dot={{
                                                r: 3,
                                                fill: "#0369a1",
                                                strokeWidth: 0,
                                            }}
                                            activeDot={{ r: 5 }}
                                            zIndex={50}
                                        >
                                            <LabelList
                                                dataKey="tempMax"
                                                position="top"
                                                offset={6}
                                                fill="#334155"
                                                fontSize={11}
                                                fontWeight={600}
                                                formatter={(label) =>
                                                    `${Math.round(Number(label))}°${tempUnitSuffix}`
                                                }
                                            />
                                        </Line>
                                        <Line
                                            type="monotone"
                                            dataKey="tempMin"
                                            name={LanguagesHelper.Caption("Low")}
                                            stroke="#0ea5e9"
                                            strokeWidth={2}
                                            dot={{
                                                r: 3,
                                                fill: "#0ea5e9",
                                                strokeWidth: 0,
                                            }}
                                            activeDot={{ r: 5 }}
                                            zIndex={50}
                                        >
                                            <LabelList
                                                dataKey="tempMin"
                                                position="bottom"
                                                offset={8}
                                                fill="#475569"
                                                fontSize={11}
                                                fontWeight={600}
                                                formatter={(label) =>
                                                    `${Math.round(Number(label))}°${tempUnitSuffix}`
                                                }
                                            />
                                        </Line>
                                    </ComposedChart>
                                </ResponsiveContainer>
                            </div>
                        </div>
                        {chartNeedsHorizontalScroll ? (
                            <div className="navigator">
                                <div className="grid">
                                    <div>
                                        <button
                                            type="button"
                                            className="btn arrow"
                                            onClick={() => chartScrollByPage(-1)}
                                        >
                                            <ChevronLeft aria-hidden size={20} strokeWidth={2} />
                                        </button>
                                    </div>
                                    <div>
                                        <button
                                            type="button"
                                            className="btn arrow"
                                            onClick={() => chartScrollByPage(1)}
                                        >
                                            <ChevronRight aria-hidden size={20} strokeWidth={2} />
                                        </button>
                                    </div>
                                </div>
                            </div>
                        ) : null}
                    </div>
                </section>
            )}
        </div>
    );
}
