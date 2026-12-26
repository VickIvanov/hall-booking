import { Tabs } from '@mantine/core';
import { IconCalculator, IconDiscount2, IconPercentage, IconTable } from '@tabler/icons-react';
import { useSearchParams } from 'react-router-dom';
import { useBusiness } from './api/business';
import { useHalls } from './api/halls';
import { PageHeader } from './components/PageHeader';
import { QueryState } from './components/QueryState';
import { RulesTab } from './pricing/RulesTab';
import { DiscountsTab } from './pricing/DiscountsTab';
import { PromoTab } from './pricing/PromoTab';
import { CalculatorTab } from './pricing/CalculatorTab';
import { useBid } from './useBid';

const TABS = ['rules', 'discounts', 'promo', 'calculator'] as const;

export function PricingPage() {
  const bid = useBid();
  const business = useBusiness(bid);
  const halls = useHalls(bid);
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab = (TABS as readonly string[]).includes(tabParam ?? '') ? tabParam! : 'rules';

  return (
    <>
      <PageHeader
        title="Тарифы"
        description="Цена зависит от зала, дня недели, времени суток и длительности бронирования"
      />
      <QueryState
        isPending={business.isPending || halls.isPending}
        error={business.error ?? halls.error}
        onRetry={() => void halls.refetch()}
      >
        {business.data && halls.data && (
          <Tabs
            value={tab}
            onChange={(t) => t && setParams({ tab: t }, { replace: true })}
            keepMounted={false}
          >
            <Tabs.List mb="md">
              <Tabs.Tab value="rules" leftSection={<IconTable size={16} />}>
                Тарифная сетка
              </Tabs.Tab>
              <Tabs.Tab value="discounts" leftSection={<IconPercentage size={16} />}>
                Скидки за длительность
              </Tabs.Tab>
              <Tabs.Tab value="promo" leftSection={<IconDiscount2 size={16} />}>
                Промокоды
              </Tabs.Tab>
              <Tabs.Tab value="calculator" leftSection={<IconCalculator size={16} />}>
                Калькулятор
              </Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="rules">
              <RulesTab bid={bid} halls={halls.data} />
            </Tabs.Panel>
            <Tabs.Panel value="discounts">
              <DiscountsTab bid={bid} halls={halls.data} />
            </Tabs.Panel>
            <Tabs.Panel value="promo">
              <PromoTab bid={bid} tz={business.data.timezone} />
            </Tabs.Panel>
            <Tabs.Panel value="calculator">
              <CalculatorTab bid={bid} tz={business.data.timezone} halls={halls.data} />
            </Tabs.Panel>
          </Tabs>
        )}
      </QueryState>
    </>
  );
}
